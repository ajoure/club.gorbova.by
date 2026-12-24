// Real isolated PostgreSQL concurrency for the existing audit_logs PK contract.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import{join}from'node:path';import{createServer}from'node:net';
import assert from'node:assert/strict';import postgres from'postgres';import{build}from'esbuild';
import{bootstrap}from'../edge/historical-manual-fixture.mjs';
const bin=process.env.PG_TEST_BIN||'/opt/homebrew/opt/postgresql@17/bin',dir=mkdtempSync(join(tmpdir(),'zg27-finite-pg-'));
const srv=createServer();await new Promise(r=>srv.listen(0,'127.0.0.1',r));const port=srv.address().port;await new Promise(r=>srv.close(r));let one,two,started=false;
try{
 execFileSync(join(bin,'initdb'),['-D',join(dir,'db'),'-A','trust','--no-locale'],{stdio:'ignore'});execFileSync(join(bin,'pg_ctl'),['-D',join(dir,'db'),'-l',join(dir,'log'),'-o',`-h 127.0.0.1 -p ${port} -k ${dir}`,'-w','start'],{stdio:'ignore'});started=true;
 one=postgres({host:'127.0.0.1',port,database:'postgres',max:1,prepare:false,onnotice:()=>{}});two=postgres({host:'127.0.0.1',port,database:'postgres',max:1,prepare:false,onnotice:()=>{}});
 await one.unsafe(bootstrap);await one.unsafe('ALTER TABLE audit_logs ADD COLUMN actor_label text');
 await build({entryPoints:['supabase/functions/_shared/finite-installment-progress.ts'],outfile:join(dir,'helper.mjs'),bundle:true,format:'esm',platform:'node'});
 const {recordFiniteInstallmentRounding:record}=await import(join(dir,'helper.mjs'));
 const adapter=sql=>({from(table){assert.equal(table,'audit_logs');return {async upsert(row,opts){assert.equal(opts.onConflict,'id');assert.equal(opts.ignoreDuplicates,true);try{await sql`INSERT INTO audit_logs(id,actor_type,actor_label,action,meta) VALUES(${row.id},${row.actor_type},${row.actor_label},${row.action},${sql.json(row.meta)}) ON CONFLICT(id) DO NOTHING`;return {error:null}}catch(error){return {error}}}}}});
 const input={orderId:'10000000-0000-4000-8000-000000000001',productId:'e71c0dbb-baf2-4b6c-a950-bf0f728708af',paymentUid:'synthetic-last',paidMinor:88998,paidCount:3,block:{model:'bepaid_finite_subscription',rounding_mode:'floor_to_kopeck',billing_cycles:3,per_payment_byn:296.66,effective_total_byn:889.98,rounding_delta_byn:-0.02}};
 const before=(await one`SELECT count(*)::int n FROM payments_v2`)[0].n;
 await record(adapter(one),{...input,paidCount:1,paidMinor:29666});assert.equal((await one`SELECT count(*)::int n FROM audit_logs`)[0].n,0);
 await Promise.all([record(adapter(one),input),record(adapter(two),{...input,paymentUid:'synthetic-concurrent'})]);
 await record(adapter(one),input);const rows=await one`SELECT * FROM audit_logs WHERE action='installment.rounding_written_off'`;assert.equal(rows.length,1);assert.equal(rows[0].meta.rounding_minor,2);assert.equal(rows[0].meta.paid_minor,88998);
 assert.equal((await one`SELECT count(*)::int n FROM payments_v2`)[0].n,before);
 await assert.rejects(record(adapter(one),{...input,block:{...input.block,rounding_delta_byn:-0.03}}),/contract_invalid/);
 await one`ALTER TABLE audit_logs RENAME TO audit_logs_unavailable`;await assert.rejects(record(adapter(one),input),/audit_failed/);
 console.log('ZG27 finite PostgreSQL PASS: receipt threshold, concurrent/replay single audit, no payment writes, excessive concession and unavailable audit rejected');
}finally{await one?.end();await two?.end();if(started)execFileSync(join(bin,'pg_ctl'),['-D',join(dir,'db'),'-m','fast','-w','stop'],{stdio:'ignore'});rmSync(dir,{recursive:true,force:true})}
