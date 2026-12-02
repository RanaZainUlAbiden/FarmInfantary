import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {createScratchDb,loadEnv} from './lib/pg-harness.mjs';
import {migrate} from '../../db/migration-runner.mjs';
import {bootstrapSuperAdmin} from '../../server/src/auth/bootstrap.js';
import {buildServer} from '../../server/src/server.js';
import {provisionAuthRole,attestAuthRole} from '../../db/auth-role.mjs';
import {createRequire} from 'node:module';
if(!loadEnv())throw new Error('DATABASE_URL required');
const f=await createScratchDb('admin'),q=(sql,params=[])=>f.pool.query(sql,params),password='admin workflow verification password';
const origin='http://localhost:4200',env={...process.env,NODE_ENV:'development',AUTH_MODE:'session',APP_ORIGIN:origin,SESSION_SECRET:randomBytes(32).toString('hex')};
let app,authPool,authCreated=false,root,ownerCookie,staffCookie,farmId,ownerId,staffId,passed=0;const revoked=[];
const authRole='vp_auth_'+randomBytes(6).toString('hex');
const check=async(label,fn)=>{await fn();passed++;console.log('  PASS  '+label);};
const req=(method,url,payload,cookie=root,headers={})=>app.inject({method,url,...(payload===undefined?{}:{payload}),headers:{origin,...(cookie?{cookie}:{}),...headers}});
const ok=r=>{assert.equal(r.statusCode,200,r.body);assert.equal(r.json().success,true,r.body);return r.json();};
const login=async username=>{const r=await req('POST','/api/auth/login',{username,password},null);ok(r);return r.headers['set-cookie'].split(';')[0];};
const farms=async()=>ok(await req('GET','/api/admin/farms')).farms;
const currentFarm=async()=> (await farms()).find(x=>x.farm_id===farmId);
const currentUser=async()=>ok(await req('GET',`/api/admin/farms/${farmId}/users`)).users.find(u=>u.user_id===staffId);
const saveFarm=async overrides=>{const a=await currentFarm();return req('PUT',`/api/admin/farms/${farmId}`,{farmName:a.farm_name,businessType:a.business_type,status:a.status,seatLimit:a.staff_seat_limit,allowStaffCreation:a.can_admin_add_staff===1,expectedVersion:a.admin_version,...overrides});};
try {
 await q(readFileSync(new URL('../../db/migrations/001_initial_schema.sql',import.meta.url),'utf8'));
 await migrate(f.pool,{schema:f.schema,historySchema:f.schema+'_meta',baseline:true});
 await bootstrapSuperAdmin(f.pool,'admin.root',password);
 const authPassword=randomBytes(32).toString('base64url');await provisionAuthRole(f.pool,{role:authRole,password:authPassword,schema:f.schema});authCreated=true;
 const url=new URL(process.env.DATABASE_URL);url.username=authRole;url.password=authPassword;url.search='';const {Pool}=createRequire(new URL('../../server/package.json',import.meta.url))('pg');authPool=new Pool({connectionString:url.toString(),max:4});await attestAuthRole(authPool,{schema:f.schema});
 ({app}=await buildServer({env,pool:authPool,authOptions:{onRevokeUser:async id=>revoked.push(id)}}));root=await login('admin.root');
 await check('private auth login has no business access, audit mutation or credential reset via role reuse',async()=>{
  await assert.rejects(authPool.query('SELECT * FROM expenses'));await assert.rejects(authPool.query('DELETE FROM audit_events'));await assert.rejects(authPool.query('SELECT password_hash FROM farms'));
  await assert.rejects(provisionAuthRole(f.pool,{role:authRole,password:randomBytes(32).toString('base64url'),schema:f.schema}),/already exists/);
 });
 await check('admin endpoints require cookie identity and same origin without leaking errors',async()=>{
  assert.equal((await req('GET','/api/admin/farms',undefined,null)).statusCode,401);
  assert.equal((await req('POST','/api/admin/farms',{},{origin:'https://evil.example'})).statusCode,401); // malformed cookie is not an identity
  assert.equal((await req('POST','/api/admin/farms',{},root,{origin:'https://evil.example'})).statusCode,403);
  assert.equal((await req('GET','/api/admin/farms',undefined,root,{'x-fi-session-context':'999:platform'})).statusCode,409);
 });
 await check('new farm and its Argon2id owner are provisioned atomically with zero staff seats',async()=>{
  const r=ok(await req('POST','/api/admin/farms',{farmName:'Admin QA Farm',businessType:'all',username:'admin.owner',password}));farmId=r.farmId;ownerId=r.user.user_id;
  assert.equal(r.user.role,'farm_admin');assert.ok(!JSON.stringify(r).includes('password_hash'));
  const a=await currentFarm();assert.equal(a.staff_seat_limit,0);assert.equal(a.can_admin_add_staff,0);
  assert.match((await q('SELECT password_hash FROM users WHERE user_id=$1',[ownerId])).rows[0].password_hash,/^\$argon2id\$/);
  ownerCookie=await login('admin.owner');
 });
 await check('duplicate usernames roll back farm creation and its audit event',async()=>{
  const before=(await farms()).length,events=Number((await q('SELECT count(*) AS n FROM audit_events')).rows[0].n);
  assert.equal((await req('POST','/api/admin/farms',{farmName:'Rollback Farm',businessType:'broiler_distribution',username:'admin.owner',password})).statusCode,409);
  assert.equal((await farms()).length,before);assert.equal(Number((await q('SELECT count(*) AS n FROM audit_events')).rows[0].n),events);
 });
 await check('farm admins cannot call platform endpoints or grant themselves delegation',async()=>{
  for(const path of ['/api/admin/farms','/api/admin/permissions','/api/admin/audit'])assert.equal((await req('GET',path,undefined,ownerCookie)).statusCode,403);
  assert.equal((await req('POST','/api/account/staff',{username:'forged.staff',password,role:'super_admin'},ownerCookie)).statusCode,400);
  assert.equal((await req('POST','/api/account/staff',{username:'delegation.denied',password},ownerCookie)).statusCode,403);
 });
 await check('zero seat quota is enforced for platform creation too',async()=>{
  assert.equal((await req('POST',`/api/admin/farms/${farmId}/staff`,{username:'quota.denied',password})).statusCode,409);
 });
 await check('quota and delegated creation are explicit and metadata updates reject stale revisions',async()=>{
  const old=await currentFarm();ok(await saveFarm({seatLimit:2,allowStaffCreation:true}));
  assert.equal((await saveFarm({expectedVersion:old.admin_version,seatLimit:99})).statusCode,409);
  const r=ok(await req('POST','/api/account/staff',{username:'admin.staff',password},ownerCookie));staffId=r.user.user_id;staffCookie=await login('admin.staff');
  const team=ok(await req('GET','/api/account/staff',undefined,ownerCookie));assert.equal(team.farm.active_staff,1);assert.equal(team.users.length,1);
 });
 await check('delegated creation derives farm and role from the session and staff cannot administer',async()=>{
  assert.equal((await req('POST','/api/account/staff',{username:'spoof.staff',password,farmId:999},ownerCookie)).statusCode,400);
  assert.equal((await req('GET','/api/account/staff',undefined,staffCookie)).statusCode,403);
  assert.equal((await req('GET','/api/admin/farms',undefined,staffCookie)).statusCode,403);
 });
 await check('permission assignment is validated, audited and immediately revokes the affected device',async()=>{
  const u=await currentUser();
  assert.equal((await req('PUT',`/api/admin/users/${staffId}/permissions`,{expectedVersion:u.auth_version,grants:[{key:'invented',view:true,create:false,edit:false,delete:false}]})).statusCode,400);
  ok(await req('PUT',`/api/admin/users/${staffId}/permissions`,{expectedVersion:u.auth_version,grants:[{key:'distribution.inventory',view:true,create:false,edit:false,delete:false}]}));
  assert.ok(revoked.includes(staffId));assert.equal((await req('GET','/api/auth/me',undefined,staffCookie)).statusCode,401);
  const grants=ok(await req('GET',`/api/admin/users/${staffId}/permissions`));assert.equal(grants.grants.length,1);
 });
 await check('unchanged permission saves keep sessions and stale editors cannot overwrite newer grants',async()=>{
  staffCookie=await login('admin.staff');const u=await currentUser(),payload={expectedVersion:u.auth_version,grants:[{key:'distribution.inventory',view:true,create:false,edit:false,delete:false}]};
  assert.equal(ok(await req('PUT',`/api/admin/users/${staffId}/permissions`,payload)).changed,false);ok(await req('GET','/api/auth/me',undefined,staffCookie));
  assert.equal((await req('PUT',`/api/admin/users/${staffId}/permissions`,{...payload,expectedVersion:u.auth_version-1})).statusCode,409);
 });
 await check('lowering quota below usage is allowed and blocks new active staff',async()=>{
  ok(await saveFarm({seatLimit:0}));assert.equal((await req('POST',`/api/admin/farms/${farmId}/staff`,{username:'quota.full',password})).statusCode,409);
 });
 await check('suspension frees seats and reactivation must acquire a seat',async()=>{
  let u=await currentUser();ok(await req('PUT',`/api/admin/users/${staffId}/status`,{expectedVersion:u.auth_version,status:'suspended'}));
  u=await currentUser();assert.equal((await req('PUT',`/api/admin/users/${staffId}/status`,{expectedVersion:u.auth_version,status:'active'})).statusCode,409);
  ok(await saveFarm({seatLimit:1}));ok(await req('PUT',`/api/admin/users/${staffId}/status`,{expectedVersion:u.auth_version,status:'active'}));
 });
 await check('concurrent insertions cannot exceed the row-locked quota',async()=>{
  ok(await saveFarm({seatLimit:3}));const hash=(await q('SELECT password_hash FROM users WHERE user_id=$1',[staffId])).rows[0].password_hash;
  const results=await Promise.allSettled(Array.from({length:10},(_,i)=>q("INSERT INTO users(farm_id,username,password_hash,role) VALUES($1,$2,$3,'staff')",[farmId,'race.staff.'+i,hash])));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,2);
  assert.equal((await currentFarm()).active_staff,3);
 });
 await check('disabling delegation takes effect on the next create request',async()=>{
  ok(await saveFarm({allowStaffCreation:false,seatLimit:4}));assert.equal((await req('POST','/api/account/staff',{username:'delegation.revoked',password},ownerCookie)).statusCode,403);
 });
 await check('password resets revoke devices and never put passwords or hashes in audit JSON',async()=>{
  staffCookie=await login('admin.staff');const u=await currentUser();ok(await req('POST',`/api/admin/users/${staffId}/password`,{expectedVersion:u.auth_version,password:'replacement workflow password'}));
  assert.equal((await req('GET','/api/auth/me',undefined,staffCookie)).statusCode,401);
  const events=ok(await req('GET','/api/admin/audit')).events;assert.ok(events.some(e=>e.action==='user.password'));assert.ok(!JSON.stringify(events).includes(password));assert.ok(!JSON.stringify(events).includes('argon2'));
 });
 await check('suspending a farm revokes all farm sessions and reactivation does not revive old cookies',async()=>{
  ok(await saveFarm({status:'suspended'}));assert.equal((await req('GET','/api/auth/me',undefined,ownerCookie)).statusCode,401);
  ok(await saveFarm({status:'active'}));assert.equal((await req('GET','/api/auth/me',undefined,ownerCookie)).statusCode,401);ownerCookie=await login('admin.owner');
 });
 await check('audit failure rolls back the entire mutation and returns sanitized failure',async()=>{
  await q("CREATE FUNCTION fail_audit_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'PRIVATE AUDIT DETAILS'; END; $$");
  await q('CREATE TRIGGER fail_audit_fixture BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION fail_audit_fixture()');
  const count=(await farms()).length,r=await req('POST','/api/admin/farms',{farmName:'Atomic rollback',businessType:'all',username:'audit.rollback',password});
  assert.equal(r.statusCode,503);assert.ok(!r.body.includes('PRIVATE'));assert.equal((await farms()).length,count);
  assert.equal((await q("SELECT count(*)::int AS n FROM users WHERE username='audit.rollback'")).rows[0].n,0);await q('DROP TRIGGER fail_audit_fixture ON audit_events');
 });
 await check('platform owner cannot be suspended or reset through tenant user routes and cannot enter business records',async()=>{
  const id=(await q("SELECT user_id FROM users WHERE role='super_admin'")).rows[0].user_id;
  assert.equal((await req('PUT',`/api/admin/users/${id}/status`,{expectedVersion:1,status:'suspended'})).statusCode,404);
  assert.equal((await req('GET','/api/company/accounts')).statusCode,403);
  assert.equal((await req('GET','/api/admin/farms?limit=100000')).json().farms.length,1);
 });
 await check('platform provisioning offers exactly three combined module choices and owners retain the saved choice on sign-in',async()=>{
  for(const [index,bundle] of ['broiler_distribution','layer_distribution','all'].entries()){
   const username='bundle.owner.'+index,r=ok(await req('POST','/api/admin/farms',{farmName:'Bundle QA '+index,businessType:bundle,username,password}));
   const cookie=await login(username),identity=ok(await req('GET','/api/auth/me',undefined,cookie));assert.equal(identity.user.farm.business_type,bundle);assert.equal(identity.user.farmId,r.farmId);
   for(const next of ['broiler_distribution','layer_distribution','all'])assert.equal((await req('PATCH','/api/account/business-type',{businessType:next},cookie)).statusCode,403);
   const restored=ok(await req('GET','/api/auth/me',undefined,await login(username)));assert.equal(restored.user.farm.business_type,bundle);
   const metadata=ok(await req('GET',`/api/admin/farms/${r.farmId}`)).farm;
   const input={farmName:metadata.farm_name,businessType:bundle==='all'?'layer_distribution':'all',status:metadata.status,seatLimit:0,allowStaffCreation:false,expectedVersion:metadata.admin_version};
   assert.equal((await req('PUT',`/api/admin/farms/${r.farmId}`,input,cookie)).statusCode,403);
   assert.equal((await req('POST','/api/admin/farms',{farmName:'Self provision',businessType:'all',username:'self.provision',password},cookie)).statusCode,403);
   ok(await req('PUT',`/api/admin/farms/${r.farmId}`,input));
   assert.equal((await req('GET','/api/auth/me',undefined,cookie)).statusCode,401);
   const reassigned=ok(await req('GET','/api/auth/me',undefined,await login(username)));assert.equal(reassigned.user.farm.business_type,input.businessType);
  }
 });
 await check('standalone choices are refused in platform create/edit and owner requests remain forbidden',async()=>{
  for(const businessType of ['broiler','layer','distribution','invalid']){
   assert.equal((await req('POST','/api/admin/farms',{farmName:'Refused bundle',businessType,username:'refused.bundle',password})).statusCode,400);
   assert.equal((await saveFarm({businessType})).statusCode,400);
   assert.equal((await req('PATCH','/api/account/business-type',{businessType},ownerCookie)).statusCode,403);
  }
 });
 // ── Farm staff accounts at creation, and permanent farm deletion ───────────────────────────
 const seedRow=async(c,table,values)=>{
  const cols=(await c.query("SELECT column_name,data_type,column_default,is_nullable,is_identity FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 ORDER BY ordinal_position",[table])).rows;
  const row={};for(const col of cols){if(col.column_name in values)row[col.column_name]=values[col.column_name];else if(col.is_nullable==='NO'&&col.column_default===null&&col.is_identity!=='YES')row[col.column_name]=/int|double|numeric|real/.test(col.data_type)?1:'x';}
  const names=Object.keys(row);return (await c.query(`INSERT INTO ${table}(${names.join(',')}) VALUES(${names.map((_,i)=>'$'+(i+1)).join(',')}) RETURNING *`,names.map(n=>row[n]))).rows[0];
 };
 const inTenant=async(id,work)=>{const c=await f.pool.connect();try{await c.query('BEGIN');await c.query("SELECT set_config('app.farm_id',$1,true)",[String(id)]);const out=await work(c);await c.query('COMMIT');return out;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}};
 const seedFarmData=id=>inTenant(id,async c=>{
  const unit=await seedRow(c,'farm_units',{farm_id:id,module_type:'broiler',unit_name:'Shed'});
  const flock=await seedRow(c,'flocks',{farm_id:id,flock_name:'Flock 1',unit_id:unit.unit_id});
  await c.query("SELECT set_config('app.broker_workflow','on',true)");
  const sale=await seedRow(c,'sales',{farm_id:id,flock_id:flock.flock_id,broker_managed:1});
  const pay=await seedRow(c,'broker_payments',{farm_id:id,sale_id:sale.sale_id,flock_id:flock.flock_id,method:'cash',request_id:'req-'+id,request_hash:'h'});
  await seedRow(c,'bank_ledger',{farm_id:id,reference_type:'broker_payment',reference_id:String(pay.payment_id??1)});
  await c.query("SELECT set_config('app.broker_workflow','',true)");
  await seedRow(c,'expenses',{farm_id:id,flock_id:flock.flock_id});await seedRow(c,'customers',{farm_id:id});
  return {flock,sale};
 });
 const tenantRows=async id=>{const tables=(await q("SELECT c.relname FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='farm_id' AND NOT a.attisdropped WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' AND c.relname<>'audit_events'")).rows.map(r=>r.relname);let n=0;const left=[];for(const t of tables){const c=Number((await q(`SELECT count(*) AS n FROM ${t} WHERE farm_id=$1`,[id])).rows[0].n);if(c){n+=c;left.push(t+':'+c);}}return {n,left};};
 let seatFarm,seatOwner;
 await check('platform sets how many staff accounts a new farm may have; owners can create exactly that many',async()=>{
  for(const staffSeats of [-1,2.5,'3',1_000_001])assert.equal((await req('POST','/api/admin/farms',{farmName:'Bad seats',businessType:'all',username:'bad.seats',password,staffSeats})).statusCode,400);
  const r=ok(await req('POST','/api/admin/farms',{farmName:'Seats Farm',businessType:'all',username:'seats.owner',password,staffSeats:2}));seatFarm=r.farmId;seatOwner=await login('seats.owner');
  const meta=ok(await req('GET',`/api/admin/farms/${seatFarm}`)).farm;assert.equal(meta.staff_seat_limit,2);assert.equal(meta.can_admin_add_staff,1);
  ok(await req('POST','/api/account/staff',{username:'seats.staff1',password},seatOwner));ok(await req('POST','/api/account/staff',{username:'seats.staff2',password},seatOwner));
  const third=await req('POST','/api/account/staff',{username:'seats.staff3',password},seatOwner);assert.equal(third.statusCode,409);assert.match(third.json().error,/seat limit/i);
  const none=ok(await req('POST','/api/admin/farms',{farmName:'No Seats Farm',businessType:'all',username:'noseats.owner',password}));
  assert.equal(ok(await req('GET',`/api/admin/farms/${none.farmId}`)).farm.staff_seat_limit,0);
  assert.equal((await req('POST','/api/account/staff',{username:'noseats.staff',password},await login('noseats.owner'))).statusCode,403);
 });
 await check('deleting a farm needs the exact name, a current revision and a platform administrator',async()=>{
  const seeded=await seedFarmData(seatFarm);assert.ok(seeded.sale.sale_id);
  const meta=ok(await req('GET',`/api/admin/farms/${seatFarm}`)).farm,url=`/api/admin/farms/${seatFarm}/delete`;
  assert.equal((await req('POST',url,{confirmName:'seats farm',expectedVersion:meta.admin_version})).statusCode,400);
  assert.equal((await req('POST',url,{confirmName:'',expectedVersion:meta.admin_version})).statusCode,400);
  assert.equal((await req('POST',url,{confirmName:meta.farm_name,expectedVersion:meta.admin_version+7})).statusCode,409);
  assert.equal((await req('POST',url,{confirmName:meta.farm_name,expectedVersion:meta.admin_version,extra:1})).statusCode,400);
  assert.equal((await req('POST',url,{confirmName:meta.farm_name,expectedVersion:meta.admin_version},seatOwner)).statusCode,403);
  assert.equal((await req('POST',url,{confirmName:meta.farm_name,expectedVersion:meta.admin_version},null)).statusCode,401);
  assert.ok((await tenantRows(seatFarm)).n>5,'seed data should exist before deletion');
 });
 await check('ordinary deletes still refuse broker-managed history after the purge function exists',async()=>{
  const other=ok(await req('POST','/api/admin/farms',{farmName:'Other Farm',businessType:'all',username:'other.owner',password,staffSeats:1})).farmId;
  const s=await seedFarmData(other);
  await assert.rejects(inTenant(other,c=>c.query('DELETE FROM sales WHERE sale_id=$1',[s.sale.sale_id])),/broker account/i);
  await assert.rejects(inTenant(other,c=>c.query('DELETE FROM flocks WHERE flock_id=$1',[s.flock.flock_id])),/broker sales/i);
  globalThis.__otherFarm=other;
 });
 await check('platform deletion erases the farm, logins, sessions and every record atomically, keeps the audit trail and leaves other farms alone',async()=>{
  const other=globalThis.__otherFarm,beforeOther=(await tenantRows(other)).n,ownerIds=(await q('SELECT user_id FROM users WHERE farm_id=$1',[seatFarm])).rows.map(r=>r.user_id);
  assert.equal(ownerIds.length,3);assert.ok((await q('SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=ANY($1)',[ownerIds])).rows[0].n>=1);
  const meta=ok(await req('GET',`/api/admin/farms/${seatFarm}`)).farm;revoked.length=0;
  // A business is only erased while a recent passed backup is on record.
  await q('DELETE FROM auth_login_limits');
  const refused=await req('POST',`/api/admin/farms/${seatFarm}/delete`,{confirmName:meta.farm_name,expectedVersion:meta.admin_version});
  assert.equal(refused.statusCode,409);assert.match(refused.json().error,/backup/i);assert.equal((await tenantRows(seatFarm)).n>5,true);
  await q("INSERT INTO platform_backup_reports(reported_at,ok,bytes,tables,rows_total) VALUES(EXTRACT(EPOCH FROM now())::bigint-3*86400,true,1,1,1)");
  assert.equal((await req('POST',`/api/admin/farms/${seatFarm}/delete`,{confirmName:meta.farm_name,expectedVersion:meta.admin_version})).statusCode,409,'a backup from 3 days ago is too old');
  await q("INSERT INTO platform_backup_reports(ok,bytes,tables,rows_total) VALUES(true,1,1,1)");
  const done=ok(await req('POST',`/api/admin/farms/${seatFarm}/delete`,{confirmName:'  '+meta.farm_name+' ',expectedVersion:meta.admin_version}));
  assert.equal(done.deleted,true);assert.equal(done.users,3);assert.ok(done.records>5);
  const left=await tenantRows(seatFarm);assert.deepEqual(left,{n:0,left:[]});
  assert.equal((await q('SELECT count(*)::int AS n FROM farms WHERE farm_id=$1',[seatFarm])).rows[0].n,0);
  assert.equal((await q('SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=ANY($1)',[ownerIds])).rows[0].n,0);
  for(const id of ownerIds)assert.ok(revoked.includes(id),'live sessions of deleted users are revoked');
  assert.equal((await req('GET','/api/auth/me',undefined,seatOwner)).statusCode,401);
  assert.equal((await req('POST','/api/auth/login',{username:'seats.owner',password},null)).statusCode,401);
  assert.ok(!(await farms()).some(x=>x.farm_id===seatFarm));
  assert.equal((await req('GET',`/api/admin/farms/${seatFarm}`)).statusCode,404);
  const ev=(await q("SELECT actor_id,farm_id,target_id,details FROM audit_events WHERE action='farm.deleted' AND farm_id=$1",[seatFarm])).rows;
  assert.equal(ev.length,1);assert.equal(ev[0].details.farmName,'Seats Farm');assert.equal(ev[0].details.users,3);
  assert.ok((await q("SELECT count(*)::int AS n FROM audit_events WHERE farm_id=$1 AND action='farm.created'",[seatFarm])).rows[0].n===1,'earlier audit history is kept');
  assert.equal((await tenantRows(other)).n,beforeOther);assert.ok(beforeOther>5);
  assert.equal((await req('POST',`/api/admin/farms/${seatFarm}/delete`,{confirmName:meta.farm_name,expectedVersion:meta.admin_version})).statusCode,404);
  ok(await req('POST','/api/admin/farms',{farmName:'Seats Farm',businessType:'all',username:'seats.owner',password}));
 });
 await check('a failure during deletion rolls everything back',async()=>{
  const other=globalThis.__otherFarm,before=(await tenantRows(other)).n,meta=ok(await req('GET',`/api/admin/farms/${other}`)).farm;
  await q("CREATE FUNCTION fail_delete_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'PRIVATE DELETE DETAILS'; END; $$");
  await q('CREATE TRIGGER fail_delete_fixture BEFORE DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION fail_delete_fixture()');
  const r=await req('POST',`/api/admin/farms/${other}/delete`,{confirmName:meta.farm_name,expectedVersion:meta.admin_version});
  assert.ok(r.statusCode>=400);assert.ok(!r.body.includes('PRIVATE'));
  assert.equal((await tenantRows(other)).n,before);assert.equal((await q("SELECT count(*)::int AS n FROM audit_events WHERE action='farm.deleted' AND farm_id=$1",[other])).rows[0].n,0);
  assert.equal(ok(await req('GET',`/api/admin/farms/${other}`)).farm.farm_name,'Other Farm');
  await q('DROP TRIGGER fail_delete_fixture ON expenses');await q('DROP FUNCTION fail_delete_fixture()');
 });
 console.log('ALL CHECKS PASSED — '+passed+' admin provisioning/seat/audit scenarios');
} finally {await app?.close();await authPool?.end();await q(`DROP SCHEMA IF EXISTS ${f.schema}_meta CASCADE`);await f.close();if(authCreated){const {Pool}=createRequire(new URL('../../server/package.json',import.meta.url))('pg'),p=new Pool({connectionString:process.env.DATABASE_URL});try{await p.query('DROP ROLE '+authRole);}finally{await p.end();}}}
