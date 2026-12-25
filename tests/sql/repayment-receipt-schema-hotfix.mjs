import {installNativeAutomation} from './fixtures/replacement-native-automation.mjs';
// Isolated PostgreSQL; no production URL or business calls.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import{join}from'node:path';import{createServer}from'node:net';
import assert from'node:assert/strict';import postgres from'postgres';import{bootstrap,ids}from'../edge/historical-manual-fixture.mjs';
const bin=process.env.PG_TEST_BIN||'/opt/homebrew/opt/postgresql@17/bin',dir=mkdtempSync(join(tmpdir(),'replacement-pg-'));
const srv=createServer();await new Promise(r=>srv.listen(0,'127.0.0.1',r));const port=srv.address().port;await new Promise(r=>srv.close(r));let one,two,started=false;
try{
 execFileSync(join(bin,'initdb'),['-D',join(dir,'db'),'-A','trust','--no-locale']);execFileSync(join(bin,'pg_ctl'),['-D',join(dir,'db'),'-l',join(dir,'log'),'-o',`-h 127.0.0.1 -p ${port} -k ${dir}`,'-w','start']);started=true;
 one=postgres({host:'127.0.0.1',port,database:'postgres',max:1,prepare:false,types:{preciseTime:{to:1184,from:[1184],serialize:x=>x instanceof Date?x.toISOString():x,parse:x=>x}},onnotice:()=>{}});two=postgres({host:'127.0.0.1',port,database:'postgres',max:1,prepare:false,types:{preciseTime:{to:1184,from:[1184],serialize:x=>x instanceof Date?x.toISOString():x,parse:x=>x}},onnotice:()=>{}});
 await one.unsafe(bootstrap);
 await one.unsafe("SET request.jwt.claim.role='service_role'");await two.unsafe("SET request.jwt.claim.role='service_role'");
 await one.unsafe("CREATE TABLE payment_reconcile_queue(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tracking_id text,status text,status_normalized text,bepaid_uid text,processed_order_id uuid,processed_at timestamptz,last_error text);ALTER TABLE provider_subscriptions ADD COLUMN user_id uuid DEFAULT '"+ids.user+"',ADD COLUMN profile_id uuid,ADD COLUMN amount_cents bigint,ADD COLUMN currency text,ADD COLUMN interval_days integer,ADD COLUMN meta jsonb DEFAULT '{}';");
 await one.unsafe(`CREATE TYPE order_status AS ENUM('pending','partial','paid','canceled','refunded','partial_refund','needs_mapping','lead');

 ALTER TABLE payments_v2 ADD COLUMN deleted_at timestamptz,ADD COLUMN reference_payment_id uuid;`);
 await one.unsafe(`CREATE TABLE installment_payments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),order_id uuid,user_id uuid,currency text,amount numeric,payment_number int,status text,error_message text,updated_at timestamptz DEFAULT now(),due_date timestamptz DEFAULT now()-interval '2 days',payment_id uuid,charge_attempts int DEFAULT 0,last_attempt_at timestamptz);ALTER TABLE subscriptions_v2 ADD COLUMN next_charge_at timestamptz;ALTER TABLE orders_v2 ADD COLUMN bepaid_subscription_id text;ALTER TABLE provider_subscriptions ADD COLUMN provider text,ADD COLUMN provider_subscription_id text,ADD COLUMN next_charge_at timestamptz;`);
 await one.unsafe("UPDATE orders_v2 SET final_price=890,paid_amount=296.67,meta='{\"zg27_installment\":{}}',product_id='e71c0dbb-baf2-4b6c-a950-bf0f728708af';UPDATE payments_v2 SET amount=296.67;");
 await one.unsafe(readFileSync('supabase/migrations/20260713090708_729c8d13-8dbe-4617-8368-1ff2b0dfdc5d.sql','utf8').split('-- ------------------------------------------------------------')[0]);
 await one.unsafe(readFileSync('supabase/migrations/20261223120000_zg27_charge_guard.sql','utf8'));
 const sub=(await one`INSERT INTO subscriptions_v2(order_id,user_id,product_id,tariff_id,status) VALUES(${ids.order},${ids.user},'e71c0dbb-baf2-4b6c-a950-bf0f728708af',${ids.tariff},'active') RETURNING *`)[0];
 await one`INSERT INTO installment_payments(order_id,user_id,currency,amount,payment_number,status) VALUES(${ids.order},${ids.user},'BYN',296.67,2,'pending'),(${ids.order},${ids.user},'BYN',296.66,3,'pending');`;
 await installNativeAutomation(one,ids);
 await one.unsafe(readFileSync('supabase/migrations/20261224100000_record_bepaid_failed_attempt.sql','utf8'));
 await one.unsafe(readFileSync('supabase/migrations/20261224090000_replace_unfulfilled_installment_schedule.sql','utf8'));
 const order=(await one`SELECT updated_at FROM orders_v2 WHERE id=${ids.order}`)[0];const payments=await one`SELECT id,updated_at FROM payments_v2`;
 const graph=await one`SELECT * FROM installment_payments`;
 const quote={expected_schedule:[...graph],replacement_v1:true,contract_version:1,agreement_model:'schedule_backed_installment_v1',original_order_id:ids.order,subscription_v2_id:sub.id,paid_minor:29667,remaining_minor:59333,schedule_minor:[59333],payment_type:'one_time',fingerprint:'synthetic',preserves_purchase:true,changes_access:false};
 let providers=[];
 const call=(db,req=ids.request,q=quote)=>db`SELECT create_existing_installment_payment_link_v1(${ids.actor},${ids.order},${sub.id},${order.updated_at},${sub.updated_at},${db.json([...payments])}::jsonb,${db.json(providers)}::jsonb,${db.json(q)}::jsonb,${'a'.repeat(48)},${req},'synthetic confirmation',true) result`;
 await one.unsafe("ALTER TABLE provider_subscriptions DROP COLUMN last_error");
 assert.equal((await one`SELECT count(*)::int n FROM information_schema.columns WHERE table_schema='public' AND table_name='provider_subscriptions' AND column_name='last_error'`)[0].n,0);
 // Run concessions in a rolled-back transaction so legacy scenarios remain unchanged.
 await assert.rejects(one.begin(async tx=>{
   const rounded={...quote,payment_type:'subscription',schedule_minor:[29666,29666],remaining_minor:59332,rounding_minor:1,rounding_writeoff_confirmed:true};
   await assert.rejects(tx.savepoint(sp=>call(sp,ids.request,{...rounded,rounding_minor:2})),/rounding_not_allowed/);
   await assert.rejects(tx.savepoint(sp=>call(sp,ids.request,{...rounded,rounding_writeoff_confirmed:false})),/rounding_not_allowed/);
   const id=(await call(tx,ids.request,rounded))[0].result.payment_link_id;
   assert.equal((await tx`SELECT count(*)::int n FROM installment_rounding_adjustments WHERE order_id=${ids.order}`)[0].n,1);
   assert.equal(Number((await tx`SELECT paid_amount FROM orders_v2 WHERE id=${ids.order}`)[0].paid_amount),296.67);
   await assert.rejects(tx.savepoint(sp=>sp`UPDATE installment_rounding_adjustments SET minor=1 WHERE order_id=${ids.order}`),/rounding_immutable/);
   await assert.rejects(tx.savepoint(sp=>sp`DELETE FROM installment_rounding_adjustments WHERE order_id=${ids.order}`),/rounding_immutable/);
   await tx`UPDATE installment_replacement_links SET provider_subscription_id='rounding-provider' WHERE link_id=${id}`;
   await tx`SELECT record_installment_replacement_receipt_v1(${id},'rounding-first',29666,'BYN',now(),'rounding-provider')`;
   assert.equal((await tx`SELECT status FROM orders_v2 WHERE id=${ids.order}`)[0].status,'partial');
   await tx`SELECT record_installment_replacement_receipt_v1(${id},'rounding-last',29666,'BYN',now(),'rounding-provider')`;
   const final=(await tx`SELECT status,paid_amount,final_price FROM orders_v2 WHERE id=${ids.order}`)[0];
   assert.equal(final.status,'paid');assert.equal(Number(final.paid_amount),889.99);assert.equal(Number(final.final_price),890);
   const recomputed=(await tx`SELECT compute_order_financial_state(${ids.order}) result`)[0].result;assert.equal(recomputed.recommended_status,'paid');assert.equal(Number(recomputed.net_paid),889.99);
   assert.equal((await tx`SELECT count(*)::int n FROM audit_logs WHERE action='installment.rounding_written_off'`)[0].n,1);
   await tx`SELECT record_installment_replacement_receipt_v1(${id},'rounding-last',29666,'BYN',now(),'rounding-provider')`;
   assert.equal((await tx`SELECT count(*)::int n FROM payments_v2 WHERE provider_payment_id='rounding-last'`)[0].n,1);
   throw Error('rounding_test_rollback');
 }),/column "last_error" of relation "provider_subscriptions" does not exist/);

 await one.unsafe(readFileSync("supabase/migrations/20261224160000_fix_installment_replacement_receipt_schema.sql","utf8"));
 // Run concessions in a rolled-back transaction so legacy scenarios remain unchanged.
 await assert.rejects(one.begin(async tx=>{
   const rounded={...quote,payment_type:'subscription',schedule_minor:[29666,29666],remaining_minor:59332,rounding_minor:1,rounding_writeoff_confirmed:true};
   await assert.rejects(tx.savepoint(sp=>call(sp,ids.request,{...rounded,rounding_minor:2})),/rounding_not_allowed/);
   await assert.rejects(tx.savepoint(sp=>call(sp,ids.request,{...rounded,rounding_writeoff_confirmed:false})),/rounding_not_allowed/);
   const id=(await call(tx,ids.request,rounded))[0].result.payment_link_id;
   assert.equal((await tx`SELECT count(*)::int n FROM installment_rounding_adjustments WHERE order_id=${ids.order}`)[0].n,1);
   assert.equal(Number((await tx`SELECT paid_amount FROM orders_v2 WHERE id=${ids.order}`)[0].paid_amount),296.67);
   await assert.rejects(tx.savepoint(sp=>sp`UPDATE installment_rounding_adjustments SET minor=1 WHERE order_id=${ids.order}`),/rounding_immutable/);
   await assert.rejects(tx.savepoint(sp=>sp`DELETE FROM installment_rounding_adjustments WHERE order_id=${ids.order}`),/rounding_immutable/);
   await tx`UPDATE installment_replacement_links SET provider_subscription_id='rounding-provider' WHERE link_id=${id}`;
   await tx`SELECT record_installment_replacement_receipt_v1(${id},'rounding-first',29666,'BYN',now(),'rounding-provider')`;
   assert.equal((await tx`SELECT status FROM orders_v2 WHERE id=${ids.order}`)[0].status,'partial');
   await tx`SELECT record_installment_replacement_receipt_v1(${id},'rounding-last',29666,'BYN',now(),'rounding-provider')`;
   const final=(await tx`SELECT status,paid_amount,final_price FROM orders_v2 WHERE id=${ids.order}`)[0];
   assert.equal(final.status,'paid');assert.equal(Number(final.paid_amount),889.99);assert.equal(Number(final.final_price),890);
   const recomputed=(await tx`SELECT compute_order_financial_state(${ids.order}) result`)[0].result;assert.equal(recomputed.recommended_status,'paid');assert.equal(Number(recomputed.net_paid),889.99);
   assert.equal((await tx`SELECT count(*)::int n FROM audit_logs WHERE action='installment.rounding_written_off'`)[0].n,1);
   await tx`SELECT record_installment_replacement_receipt_v1(${id},'rounding-last',29666,'BYN',now(),'rounding-provider')`;
   assert.equal((await tx`SELECT count(*)::int n FROM payments_v2 WHERE provider_payment_id='rounding-last'`)[0].n,1);
   throw Error('rounding_test_rollback');
 }),/rounding_test_rollback/);

 console.log("PASS reproduces42703 without fictional column; hotfix receipts partial/paid/rounding/idempotency on PostgreSQL17");
}finally{await one?.end();await two?.end();if(started)execFileSync(join(bin,'pg_ctl'),['-D',join(dir,'db'),'-m','fast','-w','stop']);rmSync(dir,{recursive:true,force:true});}
