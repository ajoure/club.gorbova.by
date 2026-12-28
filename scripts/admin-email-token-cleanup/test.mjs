import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
const external = process.env.ADMIN_CLEANUP_NATIVE_TEST === '1';
const bin = process.env.PG_BIN ?? '/opt/homebrew/opt/postgresql@17/bin';
const dir = mkdtempSync(join(tmpdir(), 'admin-email-cleanup-'));
const socket = join(dir, 'socket'); mkdirSync(socket);
const run = (name, args, input) => spawnSync(join(bin,name),args,{input,encoding:'utf8'});
const ok = r => { assert.equal(r.status,0,r.stderr); return r.stdout; };
const args = ['-X','-qAt','-v','ON_ERROR_STOP=1',...(external?[]:['-h',socket,'-p','55483','-U','postgres','-d','postgres'])];
const sql = input => ok(run('psql',[...args,'--single-transaction'],input));
try {
 if (!external) {
  ok(run('initdb',['-D',join(dir,'data'),'-U','postgres','-A','trust','--no-locale']));
  ok(run('pg_ctl',['-D',join(dir,'data'),'-l',join(dir,'postgres.log'),'-o',`-h '' -k '${socket}' -p 55483`,'-w','start']));
 }
 sql(readFileSync(new URL('./fixture.sql',import.meta.url),'utf8'));
 const migration=readFileSync(new URL('../../supabase/migrations/20261228090000_admin_email_token_cleanup.sql',import.meta.url),'utf8');
 sql(migration); sql(migration);
 sql(readFileSync(new URL('./verify.sql',import.meta.url),'utf8'));
 const denied=run('psql',args,'SET ROLE authenticated; SELECT public.cleanup_admin_email_tokens_v1();');
 assert.notEqual(denied.status,0); assert.match(denied.stderr,/permission denied/);
 // A conflicting named job must fail and roll back without replacement.
 sql("UPDATE cron.job SET schedule='0 * * * *';");
 const conflict=run('psql',[...args,'--single-transaction'],migration);
 assert.notEqual(conflict.status,0); assert.match(conflict.stderr,/admin_email_cleanup_job_conflict/);
 assert.equal(sql("SELECT schedule FROM cron.job;").trim(),'0 * * * *');
 // An audit failure rolls back both auth mutations.
 sql(`ALTER TABLE audit_logs ADD CONSTRAINT fixture_audit_failure CHECK(false) NOT VALID;
 INSERT INTO auth.one_time_tokens SELECT id,'recovery','fixture-rollback' FROM fixture_users WHERE n=2;
 UPDATE auth.users SET recovery_token='fixture-rollback' WHERE id=(SELECT id FROM fixture_users WHERE n=2);`);
 const failed=run('psql',args,'SELECT public.cleanup_admin_email_tokens_v1();');
 assert.notEqual(failed.status,0);
 assert.equal(sql("SELECT count(*) FROM auth.one_time_tokens WHERE token_hash='fixture-rollback';").trim(),'1');
 assert.equal(sql("SELECT count(*) FROM auth.users WHERE recovery_token='fixture-rollback';").trim(),'1');
 console.log('PASS native PostgreSQL: role scope, credentials/session preservation, ACL, repeat/no-op, migration/job idempotency, conflict and atomic rollback. Scheduler is a contract fixture.');
} finally {
 if(!external) { const stopped=run('pg_ctl',['-D',join(dir,'data'),'-m','fast','-w','stop']); if(stopped.status===0) rmSync(dir,{recursive:true,force:true}); }
 else rmSync(dir,{recursive:true,force:true});
}
