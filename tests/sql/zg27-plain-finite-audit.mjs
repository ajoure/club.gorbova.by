// Real isolated PostgreSQL concurrency for the existing audit_logs PK contract.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import{join}from'node:path';import{createServer}from'node:net';
import assert from'node:assert/strict';import postgres from'postgres';import{build}from'esbuild';
import{bootstrap,ids}from'../edge/historical-manual-fixture.mjs';
const bin=process.env.PG_TEST_BIN||'/opt/homebrew/opt/postgresql@17/bin',dir=mkdtempSync(join(tmpdir(),'zg27-finite-pg-'));
const srv=createServer();await new Promise(r=>srv.listen(0,'127.0.0.1',r));const port=srv.address().port;await new Promise(r=>srv.close(r));let one,two,started=false;
try{
 execFileSync(join(bin,'initdb'),['-D',join(dir,'db'),'-A','trust','--no-locale'],{stdio:'ignore'});execFileSync(join(bin,'pg_ctl'),['-D',join(dir,'db'),'-l',join(dir,'log'),'-o',`-h 127.0.0.1 -p ${port} -k ${dir}`,'-w','start'],{stdio:'ignore'});started=true;
 one=postgres({host:'127.0.0.1',port,database:'postgres',max:1,prepare:false,types:{preciseTime:{to:1184,from:[1184],serialize:x=>x instanceof Date?x.toISOString():x,parse:x=>x}},onnotice:()=>{}});two=postgres({host:'127.0.0.1',port,database:'postgres',max:1,prepare:false,types:{preciseTime:{to:1184,from:[1184],serialize:x=>x instanceof Date?x.toISOString():x,parse:x=>x}},onnotice:()=>{}});
 await one.unsafe(bootstrap);await one.unsafe('ALTER TABLE audit_logs ADD COLUMN actor_label text');
 await build({stdin:{contents: "export * from './supabase/functions/_shared/finite-installment-progress.ts'; export {syncZg27FiniteProgress} from './supabase/functions/_shared/zg27-finite-progress.ts'; export {hasValidAccess} from './supabase/functions/_shared/accessValidation.ts';",resolveDir:process.cwd()},outfile:join(dir,'helper.mjs'),bundle:true,format:'esm',platform:'node'});
 const {recordFiniteInstallmentRounding:record,syncZg27FiniteProgress:sync,hasValidAccess}=await import(join(dir,'helper.mjs'));
 const adapter=sql=>({from(table){assert.equal(table,'audit_logs');return {async upsert(row,opts){assert.equal(opts.onConflict,'id');assert.equal(opts.ignoreDuplicates,true);try{await sql`INSERT INTO audit_logs(id,actor_type,actor_label,action,meta) VALUES(${row.id},${row.actor_type},${row.actor_label},${row.action},${sql.json(row.meta)}) ON CONFLICT(id) DO NOTHING`;return {error:null}}catch(error){return {error}}}}}});
 const input={orderId:'10000000-0000-4000-8000-000000000001',productId:'e71c0dbb-baf2-4b6c-a950-bf0f728708af',paymentUid:'synthetic-last',paidMinor:88998,paidCount:3,block:{model:'bepaid_finite_subscription',rounding_mode:'floor_to_kopeck',billing_cycles:3,per_payment_byn:296.66,effective_total_byn:889.98,rounding_delta_byn:-0.02}};
 const before=(await one`SELECT count(*)::int n FROM payments_v2`)[0].n;
 await record(adapter(one),{...input,paidCount:1,paidMinor:29666});assert.equal((await one`SELECT count(*)::int n FROM audit_logs`)[0].n,0);
 await Promise.all([record(adapter(one),input),record(adapter(two),{...input,paymentUid:'synthetic-concurrent'})]);
 await record(adapter(one),input);const rows=await one`SELECT * FROM audit_logs WHERE action='installment.rounding_written_off'`;assert.equal(rows.length,1);assert.equal(rows[0].meta.rounding_minor,2);assert.equal(rows[0].meta.paid_minor,88998);
 assert.equal((await one`SELECT count(*)::int n FROM payments_v2`)[0].n,before);
 await assert.rejects(record(adapter(one),{...input,block:{...input.block,rounding_delta_byn:-0.03}}),/contract_invalid/);
 await one`ALTER TABLE audit_logs RENAME TO audit_logs_unavailable`;await assert.rejects(record(adapter(one),input),/audit_failed/);

 await one`ALTER TABLE audit_logs_unavailable RENAME TO audit_logs`;
 await one.unsafe('ALTER TABLE orders_v2 ADD COLUMN bepaid_subscription_id text');
 const block={...input.block,original_order_id:ids.order};
 await one`UPDATE orders_v2 SET product_id=${input.productId},bepaid_subscription_id='synthetic-provider',meta=${one.json({installment:block})} WHERE id=${ids.order}`;
 await one`UPDATE payments_v2 SET amount=296.66,provider='bepaid',provider_payment_id='synthetic-first' WHERE order_id=${ids.order}`;
 await one`INSERT INTO payments_v2(order_id,user_id,currency,status,provider,provider_payment_id,amount) VALUES(${ids.order},${ids.user},'BYN','succeeded','bepaid','synthetic-second',296.66),(${ids.order},${ids.user},'BYN','succeeded','bepaid','synthetic-last',296.66)`;
 const fault={audit:true,progress:false,read:false};
 const progressAdapter=sql=>({from(table){
  if(table==='audit_logs'){if(fault.audit)return {upsert:async()=>({error:Error('synthetic audit unavailable')})};return adapter(sql).from(table)}
  let patch=null,filters={};const q={select:()=>q,eq:(k,v)=>{filters[k]=v;return q},in:(k,v)=>{filters[k]=v;return q},limit:()=>q,or:(v)=>{filters.or=v;return q},
   update:v=>{patch=v;return q},
   async maybeSingle(){try{
    if(table==='orders_v2'){
     if(fault.read)return {error:Error('synthetic read failure')};
     if(patch){if(fault.progress)return {error:Error('synthetic progress failure')};const rows=await sql`UPDATE orders_v2 SET meta=${sql.json(patch.meta)},updated_at=clock_timestamp() WHERE id=${filters.id} AND updated_at=${filters.updated_at}::timestamptz RETURNING id`;return {data:rows[0]??null,error:null}}
     const rows=await sql`SELECT o.*,o.updated_at::text AS updated_at,coalesce((SELECT jsonb_agg(p) FROM payments_v2 p WHERE p.order_id=o.id),'[]'::jsonb) AS payments_v2 FROM orders_v2 o WHERE id=${filters.id}`;return {data:rows[0]??null,error:null};
    }
    if(table==='subscriptions_v2'){const rows=await sql`SELECT id,access_end_at FROM subscriptions_v2 WHERE user_id=${filters.user_id} AND status=ANY(${filters.status}) LIMIT 1`;return {data:rows[0]??null,error:null}}
    if(table==='entitlements'){const rows=await sql`SELECT id,expires_at FROM entitlements WHERE user_id=${filters.user_id} AND status='active' AND (expires_at IS NULL OR expires_at>${filters.or.split('expires_at.gt.')[1]}::timestamptz) LIMIT 1`;return {data:rows[0]??null,error:null}}
    throw Error('unexpected table '+table);
   }catch(error){return {error}}},
   then(resolve,reject){if(table!=='orders_v2')throw Error('unexpected list '+table);return sql`SELECT * FROM orders_v2 WHERE meta->>'parent_order_id'=ANY(${filters['meta->>parent_order_id']})`.then(data=>({data,error:null})).then(resolve,reject)}
  };return q;
 }});
 // Exercise the actual duplicate_ignored branch, not merely the audit helper.
 const source=readFileSync('supabase/functions/bepaid-webhook/index.ts','utf8');const start=source.indexOf('        if (existingPayment && !isRetryableLifecycleReplay) {');const end=source.indexOf('        if (existingPayment && isRetryableLifecycleReplay)',start);
 const AsyncFunction=Object.getPrototypeOf(async()=>{}).constructor;
 const replay=new AsyncFunction('supabase','syncZg27FiniteProgress','existingPayment','isRetryableLifecycleReplay','existingStatus','orderV2Id','subscriptionId','transactionUid','recordWebhookEvent','rawTrackingId','startTime','trace','corsHeaders',source.slice(start,end));
 const invoke=()=>replay(progressAdapter(one),sync,{id:'synthetic-last',status:'succeeded'},false,'succeeded',ids.order,'synthetic-provider','synthetic-last',async()=>{},'synthetic-tracking',Date.now(),{},{});
 assert.equal((await invoke()).status,503);fault.audit=false;fault.progress=true;assert.equal((await invoke()).status,503);
 fault.progress=false;assert.equal((await invoke()).status,200);assert.equal((await invoke()).status,200);
 const fixed=(await one`SELECT meta FROM orders_v2 WHERE id=${ids.order}`)[0];assert.equal(fixed.meta.installment_progress.status,'completed');assert.equal(fixed.meta.installment_progress.paid_total_byn,889.98);
 assert.equal((await one`SELECT count(*)::int n FROM audit_logs WHERE meta->>'original_order_id'=${ids.order}`)[0].n,1);
 fault.read=true;assert.equal((await invoke()).status,503);fault.read=false;
 // A completed billing plan does not revoke the existing fixed-date entitlement.
 await one`INSERT INTO subscriptions_v2(order_id,user_id,product_id,tariff_id,status,access_end_at) VALUES(${ids.order},${ids.user},${input.productId},${ids.tariff},'expired','2027-04-30T21:00:00Z')`;
 await one`INSERT INTO entitlements(order_id,user_id,product_id,status,expires_at) VALUES(${ids.order},${ids.user},${input.productId},'active','2027-04-30T21:00:00Z')`;
 const access=await hasValidAccess(progressAdapter(one),ids.user,undefined,new Date('2027-03-01T00:00:00Z'));assert.equal(access.valid,true);assert.equal(access.source,'entitlement');
 console.log('ZG27 finite PostgreSQL PASS: concurrent/replay single audit; actual duplicate branch repairs audit/progress failures; reads fail closed; actual hasValidAccess survives final-cycle expired subscription via fixed entitlement; no bank calls');

}finally{await one?.end();await two?.end();if(started)execFileSync(join(bin,'pg_ctl'),['-D',join(dir,'db'),'-m','fast','-w','stop'],{stdio:'ignore'});rmSync(dir,{recursive:true,force:true})}
