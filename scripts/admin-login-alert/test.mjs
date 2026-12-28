import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
const external = process.env.ADMIN_LOGIN_NATIVE_TEST === '1';
const bin = process.env.PG_BIN ?? '/opt/homebrew/opt/postgresql@17/bin';
const dir = mkdtempSync(join(tmpdir(), 'admin-login-alert-'));
const socket = join(dir, 'socket'); mkdirSync(socket);
const run = (name, args, input) => spawnSync(join(bin,name),args,{input,encoding:'utf8'});
const ok = r => { assert.equal(r.status,0,r.stderr); return r.stdout; };
const args = ['-X','-qAt','-v','ON_ERROR_STOP=1',...(external?[]:['-h',socket,'-p','55484','-U','postgres','-d','postgres'])];
const sql = input => ok(run('psql',[...args,'--single-transaction'],'SET search_path=public,private;\n'+input));
try {
 if (!external) {
  ok(run('initdb',['-D',join(dir,'data'),'-U','postgres','-A','trust','--no-locale']));
  ok(run('pg_ctl',['-D',join(dir,'data'),'-l',join(dir,'postgres.log'),'-o',`-h '' -k '${socket}' -p 55484`,'-w','start']));
 }
 sql(readFileSync(new URL('./fixture.sql',import.meta.url),'utf8'));
 const migration=readFileSync(new URL('../../supabase/migrations/20261228130000_admin_login_alert.sql',import.meta.url),'utf8');
 sql(migration);
 sql(readFileSync(new URL('./verify.sql',import.meta.url),'utf8'));
 for(const role of ['anon','authenticated','service_role','fixture_default_executor']) {
  const r=run('psql',args,`SET ROLE ${role}; SELECT public.collect_admin_login_alerts_v1();`);
  assert.notEqual(r.status,0); assert.match(r.stderr,/permission denied/);
 }
 const service=run('psql',args,'SET ROLE service_role; SELECT public.claim_admin_login_alert_v1() IS NOT NULL;'); ok(service);
 // No direct access, including inherited defaults.
 for(const role of ['anon','authenticated','service_role','fixture_default_executor']) {
  const r=run('psql',args,`SET ROLE ${role}; SELECT * FROM private.admin_login_alert_outbox;`);
  assert.notEqual(r.status,0); assert.match(r.stderr,/permission denied/);
 }
 const platformDenied=run('psql',args,'SET ROLE fixture_default_executor; SELECT public.claim_admin_login_alert_v1();');
 assert.notEqual(platformDenied.status,0);assert.match(platformDenied.stderr,/service_role_required/);
 const platformFinish=run('psql',args,"SET ROLE fixture_default_executor; SELECT public.finish_admin_login_alert_v1(gen_random_uuid(),gen_random_uuid(),'uncertain');");
 assert.notEqual(platformFinish.status,0);assert.match(platformFinish.stderr,/service_role_required/);
 // Hold one claim transaction while a competing worker claims another event.
 sql("UPDATE private.admin_login_alert_outbox SET next_attempt_at=now() WHERE status='pending';");
 const first=spawn(join(bin,'psql'),args,{stdio:['pipe','pipe','pipe']});
 let firstOutput='',firstError='';
 first.stderr.on('data',d=>firstError+=d);
 const locked=new Promise((resolve,reject)=>{first.stdout.on('data',d=>{firstOutput+=d;if(firstOutput.includes('claim-locked'))resolve();});first.on('error',reject);});
 const firstDone=new Promise((resolve,reject)=>first.on('exit',c=>c===0?resolve():reject(Error(firstError))));
 first.stdin.end("BEGIN; SET ROLE service_role; SELECT public.claim_admin_login_alert_v1()->>'id'; SELECT 'claim-locked'; SELECT pg_sleep(0.5); COMMIT;");
 await locked;
 const second=ok(run('psql',args,"SET ROLE service_role; SELECT public.claim_admin_login_alert_v1()->>'id';")).trim();
 await firstDone;
 const firstId=firstOutput.trim().split('\n')[0];assert.notEqual(firstId,second);assert(second.length>0);
 // Concurrent collectors share a transaction-scoped lock and cannot duplicate.
 sql("INSERT INTO auth.sessions(user_id,ip,user_agent) SELECT id,'192.0.2.8','concurrent' FROM fixture_users WHERE n=1;");
 const collector=spawn(join(bin,'psql'),args,{stdio:['pipe','pipe','pipe']});
 let collectorOutput='',collectorError='';collector.stderr.on('data',d=>collectorError+=d);
 const collectorLocked=new Promise((resolve,reject)=>{collector.stdout.on('data',d=>{collectorOutput+=d;if(collectorOutput.includes('collector-locked'))resolve();});collector.on('error',reject);});
 const collectorDone=new Promise((resolve,reject)=>collector.on('exit',c=>c===0?resolve():reject(Error(collectorError))));
 collector.stdin.end("BEGIN; SELECT public.collect_admin_login_alerts_v1(); SELECT 'collector-locked'; SELECT pg_sleep(0.5); COMMIT;");
 await collectorLocked;assert.equal(sql('SELECT public.collect_admin_login_alerts_v1();').trim(),'0');await collectorDone;
 assert.equal(sql("SELECT count(*) FROM private.admin_login_alert_outbox WHERE device='concurrent';").trim(),'1');
 // Re-activation is a hard stop, so new pairs can never be silently re-baselined.
 const again=run('psql',args,'SELECT public.activate_admin_login_alerts_v1((SELECT id FROM fixture_users WHERE n=1));');
 assert.notEqual(again.status,0);assert.match(again.stderr,/already_activated/);
 // A queue failure must roll back both dedup registration and outbox insert.
 sql("ALTER TABLE admin_login_alert_outbox ADD CONSTRAINT fixture_failure CHECK(false) NOT VALID; INSERT INTO auth.sessions(user_id,ip,user_agent) SELECT id,'192.0.2.9','rollback' FROM fixture_users WHERE n=1;");
 const count=sql('SELECT count(*) FROM admin_login_alert_known;');
 const failed=run('psql',args,'SELECT collect_admin_login_alerts_v1();');assert.notEqual(failed.status,0);
 assert.equal(sql('SELECT count(*) FROM admin_login_alert_known;'),count);
 sql("ALTER TABLE private.admin_login_alert_outbox DROP CONSTRAINT fixture_failure; DELETE FROM auth.sessions WHERE user_agent='rollback'; INSERT INTO auth.sessions(user_id,ip,user_agent) SELECT f.id,'192.0.2.10','bounded-'||seq.n FROM fixture_users f CROSS JOIN generate_series(1,101) AS seq(n) WHERE f.n=1;");
 assert.equal(sql('SELECT public.collect_admin_login_alerts_v1();').trim(),'100');assert.equal(sql('SELECT public.collect_admin_login_alerts_v1();').trim(),'1');assert.equal(sql('SELECT public.collect_admin_login_alerts_v1();').trim(),'0');
 console.log('PASS native PostgreSQL: baseline, role scope, address/device dedup, delayed commit timestamp, null metadata, claims, confirmed-rejection retry, receipts, uncertainty, one test, platform grants preserved with active-role authorization and atomic rollback. Scheduler is a contract fixture.');
} finally {
 if(!external) { const stopped=run('pg_ctl',['-D',join(dir,'data'),'-m','fast','-w','stop']); if(stopped.status===0) rmSync(dir,{recursive:true,force:true}); }
 else rmSync(dir,{recursive:true,force:true});
}
