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
 await one.unsafe(readFileSync('supabase/migrations/20261225110000_recovery_failed_terminal.sql','utf8'));
 await one.unsafe("ALTER TABLE provider_subscriptions DROP COLUMN last_error");
 await one.unsafe(readFileSync('supabase/migrations/20261224160000_fix_installment_replacement_receipt_schema.sql','utf8'));
 await one.unsafe(readFileSync('supabase/migrations/20261224160100_fix_bepaid_failed_attempt_schema.sql','utf8'));
 assert.equal((await one`SELECT count(*)::int n FROM information_schema.columns WHERE table_schema='public' AND table_name='provider_subscriptions' AND column_name='last_error'`)[0].n,0);
 await one.unsafe(readFileSync('supabase/migrations/20261228120000_zg27_stored_repayment_contract.sql','utf8'));
 const order=(await one`SELECT updated_at FROM orders_v2 WHERE id=${ids.order}`)[0];const payments=await one`SELECT id,updated_at FROM payments_v2`;
 const graph=await one`SELECT * FROM installment_payments`;
 const quote={expected_schedule:[...graph],replacement_v1:true,contract_version:1,agreement_model:'schedule_backed_installment_v1',original_order_id:ids.order,subscription_v2_id:sub.id,paid_minor:29667,remaining_minor:59333,schedule_minor:[59333],payment_type:'one_time',fingerprint:'synthetic',preserves_purchase:true,changes_access:false};
 let providers=[];
 const call=(db,req=ids.request,q=quote)=>db`SELECT create_existing_installment_payment_link_v1(${ids.actor},${ids.order},${sub.id},${order.updated_at},${sub.updated_at},${db.json([...payments])}::jsonb,${db.json(providers)}::jsonb,${db.json(q)}::jsonb,${'a'.repeat(48)},${req},'synthetic confirmation',true) result`;
 // Missing hosted schedule, separate GIFT access: rollback leaves ordinary graph scenarios intact.
 await assert.rejects(one.begin(async tx=>{
   await tx`DELETE FROM installment_payments`;
   const plan={model:'zg27_application_managed_v1',policy_version:'zg27-v1',tier:'repeat',offer_id:ids.order,amounts_minor:[29667,29667,29666],total_minor:89000,interval_days:30,first_payment_delay_days:0,consent_contract:'hosted_recurring_v1'};
   await tx`UPDATE orders_v2 SET tariff_id='08059eb1-748a-4ad6-8283-e6f1efa2f40f',meta=${tx.json({zg27_installment:plan,zg27_mandate_state:'setup_failed'})} WHERE id=${ids.order}`;
   await tx`UPDATE subscriptions_v2 SET tariff_id='08059eb1-748a-4ad6-8283-e6f1efa2f40f',status='past_due' WHERE id=${sub.id}`;
   const gift=(await tx`INSERT INTO orders_v2(id,user_id,profile_id,product_id,tariff_id,status,currency,final_price,meta) SELECT gen_random_uuid(),user_id,profile_id,product_id,tariff_id,'paid','BYN',0,'{"financial_kind":"free_grant"}'::jsonb FROM orders_v2 WHERE id=${ids.order} RETURNING id`)[0];
   const gs=(await tx`INSERT INTO subscriptions_v2(order_id,user_id,product_id,tariff_id,status,access_end_at) SELECT ${gift.id},user_id,product_id,tariff_id,'active','2027-04-30T21:00:00Z' FROM orders_v2 WHERE id=${ids.order} RETURNING *`)[0];
   const q={...quote,expected_schedule:[],agreement_model:plan.model,payment_type:'subscription',schedule_minor:[29666,29666],remaining_minor:59332,rounding_minor:1,rounding_writeoff_confirmed:true};
   await assert.rejects(tx.savepoint(sp=>call(sp,ids.request,{...q,rounding_writeoff_confirmed:false})),/rounding_not_allowed/);
   const created=(await call(tx,ids.request,q))[0].result;
   assert.equal((await call(tx,ids.request,q))[0].result.payment_link_id,created.payment_link_id);
   await assert.rejects(tx.savepoint(sp=>call(sp,'00000000-0000-4000-8000-000000000099',q)),/active_link_exists|rounding_not_allowed/);
   await tx`UPDATE installment_replacement_links SET provider_subscription_id='stored-provider' WHERE link_id=${created.payment_link_id}`;
   for(const uid of ['stored-first','stored-first','stored-last','stored-last']) await tx`SELECT record_installment_replacement_receipt_v1(${created.payment_link_id},${uid},29666,'BYN',now(),'stored-provider')`;
   assert.equal((await tx`SELECT count(*)::int n FROM payments_v2 WHERE provider_payment_id IN ('stored-first','stored-last') AND order_id=${ids.order}`)[0].n,2);
   assert.equal((await tx`SELECT status FROM orders_v2 WHERE id=${ids.order}`)[0].status,'paid');
   assert.deepEqual((await tx`SELECT * FROM subscriptions_v2 WHERE id=${gs.id}`)[0],gs);
   assert.equal((await tx`SELECT count(*)::int n FROM installment_rounding_adjustments WHERE order_id=${ids.order}`)[0].n,1);
   throw Error('stored rollback');
 }),/stored rollback/);
 console.log('stored contract: confirmation, replay, original order and GIFT access PASS');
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

 const recovery=(db,link,mode='not_dispatched',actor=ids.actor,evidence='',proof={})=>db`SELECT recover_installment_replacement_v1(${actor},${link},${mode},${evidence},${db.json(proof)}::jsonb) result`;
 await assert.rejects(one.begin(async tx=>{
   const link=(await call(tx))[0].result.payment_link_id;
   await tx`UPDATE installment_replacement_links SET state='checkout_pending',checkout_attempt_id=${ids.request} WHERE link_id=${link}`;
   assert.equal((await recovery(tx,link))[0].result.recovery,'checkout_reset');
   assert.equal((await tx`UPDATE installment_replacement_links SET provider_dispatched_at=now() WHERE link_id=${link} AND state='checkout_pending' AND checkout_attempt_id=${ids.request} RETURNING link_id`).length,0);
   assert.equal((await recovery(tx,link))[0].result.recovery,'already_ready');
   // Repeated seven-day expiry with NULL attempt gets a new immutable generation.
   for(let cycle=0;cycle<3;cycle++){
     await tx`UPDATE payment_links SET expires_at=now()-interval '8 days' WHERE id=${link}`;
     assert.equal((await recovery(tx,link))[0].result.recovery,'checkout_reset');
     assert.equal((await tx`SELECT expires_at>now() valid FROM payment_links WHERE id=${link}`)[0].valid,true);
   }
   assert.equal((await tx`SELECT count(DISTINCT recovery_version)::int n FROM installment_checkout_recovery_cases WHERE link_id=${link}`)[0].n,4);

   await tx`UPDATE installment_replacement_links SET state='unknown',checkout_attempt_id=gen_random_uuid(),provider_dispatched_at=now() WHERE link_id=${link}`;
   await assert.rejects(tx.savepoint(sp=>recovery(sp,link)),/bank_proof_required/);
   await tx`INSERT INTO zg27_charge_claims(run_id,release_version,source,installment_id,order_id,amount_minor,state) VALUES(gen_random_uuid(),gen_random_uuid(),'manual',${graph[0].id},${ids.order},29667,'unknown')`;
   await assert.rejects(tx.savepoint(sp=>recovery(sp,link,'bank_document',ids.actor,'BANKCASE:positive-no-pending')),/uncertain_charge_hold/);
   await tx`DELETE FROM zg27_charge_claims`;
   const approver='00000000-0000-4000-8000-000000000099';
   await tx.unsafe(`CREATE OR REPLACE FUNCTION public.has_admin_section_access(uuid,text,text) RETURNS boolean LANGUAGE sql AS $$ SELECT $1 IN ('${ids.actor}'::uuid,'${approver}'::uuid) $$;`);
   assert.equal((await recovery(tx,link,'bank_document',ids.actor,'BANKCASE:positive-no-pending'))[0].result.recovery,'second_admin_required');
   assert.equal((await recovery(tx,link,'bank_document',ids.actor,'BANKCASE:positive-no-pending'))[0].result.recovery,'second_admin_required');
   assert.equal((await tx`SELECT state FROM installment_replacement_links WHERE link_id=${link}`)[0].state,'unknown');
   assert.equal((await recovery(tx,link,'bank_document',approver,'BANKCASE:positive-no-pending'))[0].result.recovery,'checkout_reset');
   assert.equal((await tx`SELECT count(*)::int n FROM installment_checkout_recovery_cases WHERE link_id=${link} AND approved AND consumed AND second_actor=${approver}`)[0].n,1);
   assert.equal(Number((await tx`SELECT paid_amount FROM orders_v2 WHERE id=${ids.order}`)[0].paid_amount),296.67);
   throw Error('recovery_test_rollback');
 }),/recovery_test_rollback/);
 await assert.rejects(one.begin(async tx=>{
   const rounded={...quote,payment_type:'subscription',schedule_minor:[29666,29666],remaining_minor:59332,rounding_minor:1,rounding_writeoff_confirmed:true};
   const link=(await call(tx,ids.request,rounded))[0].result.payment_link_id;
   const url='https://checkout.bepaid.by/synthetic-not-a-real-checkout';
   await tx`UPDATE installment_replacement_links SET state='unknown',checkout_attempt_id=${ids.request},provider_dispatched_at=now()-interval '25 hours',provider_subscription_id='sbs_synthetic',checkout_url=${url},checkout_created_at=now()-interval '25 hours' WHERE link_id=${link}`;
   await tx`INSERT INTO provider_subscriptions(order_id,subscription_v2_id,provider,provider_subscription_id,state) VALUES(${ids.order},${sub.id},'bepaid','sbs_synthetic','pending')`;
   const proof={id:'sbs_synthetic',state:'pending',tracking_id:`repayment:${link}:order:${ids.order}:attempt:${ids.request}`,zero_paid:true,currency:'BYN',amount:29666,checkout_url:url,billing_cycles:2,interval_days:30,infinite:false};
   assert.equal((await recovery(tx,link,'bank_pending',ids.actor,'',proof))[0].result.recovery,'provider_pending_reused');
   assert.equal((await tx`SELECT provider_subscription_id FROM installment_replacement_links WHERE link_id=${link}`)[0].provider_subscription_id,'sbs_synthetic');
   await assert.rejects(tx.savepoint(sp=>recovery(sp,link,'bank_terminal',ids.actor,'',{...proof,state:'active'})),/bank_proof/);
   for(const delta of [{zero_paid:false},{id:'sbs_foreign'},{tracking_id:'foreign'},{state:'failed_attempt'}]) {
     await assert.rejects(tx.savepoint(sp=>recovery(sp,link,'bank_terminal',ids.actor,'',{...proof,state:'failed',...delta})),/bank_proof/);
   }
   await tx`INSERT INTO payment_reconcile_queue(tracking_id,status,status_normalized) VALUES(${proof.tracking_id},'processed','authorized')`;
   await assert.rejects(tx.savepoint(sp=>recovery(sp,link,'bank_terminal',ids.actor,'',{...proof,state:'failed'})),/uncertain_charge_hold/);
   await tx`DELETE FROM payment_reconcile_queue WHERE tracking_id=${proof.tracking_id}`;
   await tx`UPDATE provider_subscriptions SET user_id='00000000-0000-0000-0000-000000000099' WHERE provider_subscription_id='sbs_synthetic'`;
   await assert.rejects(tx.savepoint(sp=>recovery(sp,link,'bank_terminal',ids.actor,'',{...proof,state:'failed'})),/provider_binding_requires_review/);
   await tx`UPDATE provider_subscriptions SET user_id=${ids.user} WHERE provider_subscription_id='sbs_synthetic'`;
   assert.equal((await recovery(tx,link,'bank_terminal',ids.actor,'',{...proof,state:'failed'}))[0].result.recovery,'checkout_reset');
   assert.equal((await tx`SELECT provider_subscription_id FROM installment_replacement_links WHERE link_id=${link}`)[0].provider_subscription_id,null);
   assert.equal((await tx`SELECT state FROM provider_subscriptions WHERE provider_subscription_id='sbs_synthetic'`)[0].state,'failed');
   throw Error('provider_recovery_rollback');
 }),/provider_recovery_rollback/);
 // Failed-attempt integration retains PR840 idempotency and calendar access.
 for(const newerAccess of [false,true])await assert.rejects(one.begin(async tx=>{
   const rounded={...quote,payment_type:'subscription',schedule_minor:[29666,29666],remaining_minor:59332,rounding_minor:1,rounding_writeoff_confirmed:true};
   const link=(await call(tx,ids.request,rounded))[0].result.payment_link_id;
   await tx`UPDATE subscriptions_v2 SET access_start_at=now()-interval '5 days',access_end_at=now()+interval '20 days' WHERE id=${sub.id}`;
   const access=(await tx`SELECT access_start_at,access_end_at FROM subscriptions_v2 WHERE id=${sub.id}`)[0];
   await tx`INSERT INTO entitlements(order_id,user_id,product_id,status,expires_at) VALUES(${ids.order},${ids.user},'e71c0dbb-baf2-4b6c-a950-bf0f728708af','active',now()+interval '20 days')`;
   const entitlement=(await tx`SELECT * FROM entitlements`)[0];
   await tx`UPDATE installment_replacement_links SET state='unknown',checkout_attempt_id=${ids.request},provider_dispatched_at=now()-interval '2 minutes' WHERE link_id=${link}`;
   const failure=()=>tx`SELECT record_installment_replacement_failure_v1(${link},${ids.request},${sub.id},'sbs_failure','owned-failure',29666,'BYN',now()-interval '1 minute','insufficient_funds',true) result`;
   assert.equal((await failure())[0].result.stale,false);await failure();
   assert.equal((await tx`SELECT status FROM subscriptions_v2 WHERE id=${sub.id}`)[0].status,'past_due');
   assert.equal((await tx`SELECT count(*)::int n FROM payments_v2 WHERE provider_payment_id='owned-failure'`)[0].n,1);
   assert.equal((await tx`SELECT failure_previous_status FROM installment_replacement_links WHERE link_id=${link}`)[0].failure_previous_status,'active');
   let other;
   if(newerAccess)other=(await tx`INSERT INTO subscriptions_v2(order_id,user_id,product_id,tariff_id,status,access_end_at) VALUES(gen_random_uuid(),${ids.user},'e71c0dbb-baf2-4b6c-a950-bf0f728708af',${ids.tariff},'active',now()+interval '40 days') RETURNING id`)[0].id;
   await tx`UPDATE installment_replacement_links SET state='unknown' WHERE link_id=${link}`;
   await tx`INSERT INTO payment_reconcile_queue(bepaid_uid,tracking_id,status,status_normalized) VALUES('owned-positive',${`repayment:${link}:order:${ids.order}:attempt:${ids.request}`},'pending','successful')`;
   await tx`SELECT record_installment_replacement_receipt_v1(${link},'owned-positive',29666,'BYN',now(),'sbs_failure',NULL,${ids.request})`;
   assert.equal((await tx`SELECT status FROM subscriptions_v2 WHERE id=${sub.id}`)[0].status,newerAccess?'superseded':'active');
   assert.deepEqual((await tx`SELECT access_start_at,access_end_at FROM subscriptions_v2 WHERE id=${sub.id}`)[0],access);
   assert.deepEqual((await tx`SELECT * FROM entitlements`)[0],entitlement);
   assert.equal((await tx`SELECT status FROM payment_reconcile_queue WHERE bepaid_uid='owned-positive'`)[0].status,'materialized');
   if(other)assert.equal((await tx`SELECT status FROM subscriptions_v2 WHERE id=${other}`)[0].status,'active');
   if(!newerAccess)assert.equal((await failure())[0].result.stale,true);
   await assert.rejects(tx.savepoint(sp=>sp`SELECT record_installment_replacement_receipt_v1(${link},'wrong-attempt',29666,'BYN',now(),'sbs_failure',NULL,gen_random_uuid())`),/attempt_mismatch/);
   throw Error('failed_attempt_integration_rollback');
 }),/failed_attempt_integration_rollback/);
 await assert.rejects(one.begin(async tx=>{
   const rounded={...quote,payment_type:'subscription',schedule_minor:[29666,29666],remaining_minor:59332,rounding_minor:1,rounding_writeoff_confirmed:true};
   const link=(await call(tx,ids.request,rounded))[0].result.payment_link_id;
   await tx`UPDATE installment_replacement_links SET state='unknown',checkout_attempt_id=${ids.request},provider_dispatched_at=now() WHERE link_id=${link}`;
   await tx`SELECT record_installment_replacement_receipt_v1(${link},'lost-response-positive',29666,'BYN',now(),'sbs_lost_response',NULL,${ids.request})`;
   assert.equal((await tx`SELECT state FROM installment_replacement_links WHERE link_id=${link}`)[0].state,'ready');
   assert.equal((await tx`SELECT count(*)::int n FROM provider_subscriptions WHERE provider_subscription_id='sbs_lost_response'`)[0].n,1);
   assert.equal((await tx`SELECT status FROM orders_v2 WHERE id=${ids.order}`)[0].status,'partial');
   throw Error('positive_bind_rollback');
 }),/positive_bind_rollback/);
 // Actual production trigger bodies, with only external event delivery collected locally.
 for(const [active,oneTime] of [[false,false],[true,false],[true,true]]){
 await assert.rejects(one.begin(async tx=>{
   const pipeline='00000000-0000-4000-8000-000000000201',stage='00000000-0000-4000-8000-000000000202';
   const cohortPipeline='00000000-0000-4000-8000-000000000203',paidStage='00000000-0000-4000-8000-000000000204',openStage='00000000-0000-4000-8000-000000000205',cohort='00000000-0000-4000-8000-000000000206';
   await tx`INSERT INTO crm_pipeline_stages VALUES(${stage},${pipeline},'open',0),(${openStage},${cohortPipeline},'open',0),(${paidStage},${cohortPipeline},'closed_won',1)`;
   await tx`UPDATE orders_v2 SET pipeline_id=${pipeline},pipeline_stage_id=${stage} WHERE id=${ids.order}`;
   for(let i=0;i<4;i++)await tx`INSERT INTO telegram_funnel_crm_bindings VALUES(gen_random_uuid(),'e71c0dbb-baf2-4b6c-a950-bf0f728708af',${cohortPipeline},${paidStage})`;
   await tx`INSERT INTO orders_v2(id,user_id,profile_id,product_id,tariff_id,currency,status,paid_amount,final_price,pipeline_id,pipeline_stage_id,meta) VALUES(${cohort},${ids.user},${ids.profile},'e71c0dbb-baf2-4b6c-a950-bf0f728708af',${ids.tariff},'BYN','pending',0,0,${cohortPipeline},${openStage},'{"source":"telegram_funnel_cohort"}')`;
   // First historic receipt already qualifies for the native funnel's paid stage.
   await tx`SELECT telegram_funnel_crm_move(${ids.profile},${cohortPipeline},${paidStage})`;
   const stageMoves=(await tx`SELECT count(*)::int n FROM audit_logs WHERE action='telegram_funnel_deal_stage'`)[0].n;
   if(active){
     await tx`INSERT INTO referral_partners(id,profile_id) VALUES('00000000-0000-4000-8000-000000000301','00000000-0000-4000-8000-000000000302')`;
     await tx`INSERT INTO referral_relationships(id,partner_id,referred_profile_id) VALUES('00000000-0000-4000-8000-000000000303','00000000-0000-4000-8000-000000000301',${ids.profile})`;
     await tx`INSERT INTO crm_pipeline_automation_rules(pipeline_id,stage_id,status,trigger_type) VALUES(${pipeline},${stage},'active','payment_received')`;
     await tx`INSERT INTO crm_pipeline_automation_rules(pipeline_id,stage_id,status,trigger_type,trigger_field) VALUES(${pipeline},${stage},'active','deal_field_changed','paid_amount')`;
   }
   const q=oneTime?quote:{...quote,payment_type:'subscription',schedule_minor:[29666,29666],remaining_minor:59332,rounding_minor:1,rounding_writeoff_confirmed:true};
   const link=(await call(tx,ids.request,q))[0].result.payment_link_id;
   assert.equal((await tx`SELECT count(*)::int n FROM crm_pipeline_automation_jobs`)[0].n,0);
   if(!oneTime)await tx`UPDATE installment_replacement_links SET provider_subscription_id='sbs_native' WHERE link_id=${link}`;
   const receipt=async uid=>tx`SELECT record_installment_replacement_receipt_v1(${link},${uid},${oneTime?59333:29666},'BYN',now(),${oneTime?null:'sbs_native'})`;
   await receipt('native-first');
   assert.equal((await tx`SELECT status FROM orders_v2 WHERE id=${ids.order}`)[0].status,oneTime?'paid':'partial');
   if(!oneTime)await receipt('native-last');
   await receipt(oneTime?'native-first':'native-last');
   assert.equal((await tx`SELECT status FROM orders_v2 WHERE id=${ids.order}`)[0].status,'paid');
   assert.equal((await tx`SELECT count(*)::int n FROM audit_logs WHERE action='telegram_funnel_deal_stage'`)[0].n,stageMoves);
   assert.equal((await tx`SELECT count(*)::int n FROM crm_pipeline_automation_jobs WHERE event_payload->>'event_type'='payment_received'`)[0].n,active?(oneTime?1:2):0);
   assert.equal((await tx`SELECT count(*)::int n FROM crm_pipeline_automation_jobs WHERE event_payload->>'event_type'='deal_field_changed'`)[0].n,active?(oneTime?1:2):0);
   assert.equal((await tx`SELECT count(*)::int n FROM referral_customer_credit_entries`)[0].n,0);
   assert.equal((await tx`SELECT count(*)::int n FROM referral_sale_attributions`)[0].n,active&&oneTime?1:0);
   if(active&&oneTime)assert.equal(Number((await tx`SELECT commission_basis_minor FROM referral_sale_attributions`)[0].commission_basis_minor),89000);
   assert.equal((await tx`SELECT count(*)::int n FROM entitlements`)[0].n,0);
   if(active){
     const control='00000000-0000-4000-8000-000000000304';
     await tx`INSERT INTO orders_v2(id,profile_id,user_id,product_id,tariff_id,currency,status,paid_amount,final_price,meta) VALUES(${control},${ids.profile},${ids.user},'e71c0dbb-baf2-4b6c-a950-bf0f728708af',${ids.tariff},'BYN','partial',0,50,'{"payment_type":"subscription"}')`;
     const id=(await tx`INSERT INTO payments_v2(order_id,user_id,amount,currency,status,provider,provider_payment_id,paid_at,is_recurring) VALUES(${control},${ids.user},50,'BYN','succeeded','bepaid','native-control',now(),true) RETURNING id`)[0].id;
     await tx`UPDATE payments_v2 SET status='succeeded' WHERE id=${id}`;
     assert.equal((await tx`SELECT count(*)::int n FROM referral_customer_credit_entries WHERE source_payment_id=${id}`)[0].n,1);
     assert.equal(Number((await tx`SELECT amount_minor FROM referral_customer_credit_entries WHERE source_payment_id=${id}`)[0].amount_minor),500);
   }
   throw Error('native_automation_rollback');
 }),/native_automation_rollback/);
 }
 console.log('PASS native CRM/referral: first-receipt funnel stage preserved, UID replay no jobs/bonus duplicates, finite debt no subscription credit, ordinary recurring control unchanged');
 const first=graph.find(x=>x.payment_number===2).id;
 await one`INSERT INTO zg27_charge_release(id,enabled,expires_at,allowed_ids,max_run_count,max_run_minor,max_day_count,max_day_minor) VALUES(true,true,now()+interval '1 hour',ARRAY[${first}::uuid],10,1000000,10,1000000)`;
 const claimed=(await one`SELECT claim_zg27_charge_v1(${first},gen_random_uuid(),'manual',false) result`)[0].result;assert.equal(claimed.allowed,true);
 await one`UPDATE zg27_charge_claims SET state='unknown'`;
 await one`UPDATE installment_payments SET status='pending'`;
 await assert.rejects(call(one),/repayment_uncertain_charge_hold/);assert.equal((await one`SELECT count(*)::int n FROM payment_links`)[0].n,0);
 await one`TRUNCATE zg27_charge_claims`;
 for(const role of ['anon','authenticated']){
 for(const table of ['installment_rounding_adjustments','installment_checkout_recovery_cases','installment_replacement_links']){
   assert.equal((await one`SELECT has_table_privilege(${role},${table},'SELECT') allowed`)[0].allowed,false);
   assert.equal((await one`SELECT has_table_privilege(${role},${table},'INSERT') allowed`)[0].allowed,false);
 }
 for(const signature of ['compute_order_financial_state(uuid)','recalc_order_totals(uuid,text,uuid)','recover_installment_replacement_v1(uuid,uuid,text,text,jsonb)','record_installment_replacement_failure_v1(uuid,uuid,uuid,text,text,bigint,text,timestamptz,text,boolean)'])
   assert.equal((await one`SELECT has_function_privilege(${role},${signature},'EXECUTE') allowed`)[0].allowed,false);

 await assert.rejects(one.begin(async sql=>{await sql.unsafe('SET LOCAL ROLE '+role);await sql`SELECT * FROM installment_replacement_links`;}),/permission denied/);
 await assert.rejects(one.begin(async sql=>{await sql.unsafe('SET LOCAL ROLE '+role);await sql`SELECT record_installment_replacement_receipt_v1(NULL,NULL,0,NULL,NULL,NULL)`;}),/permission denied/);
 }
 await assert.rejects(call(one,ids.request,{...quote,payment_type:'subscription',schedule_minor:[29667,29666]}),/equal_payments/);
 for(const source of ['cron','manual']){
 const race=await Promise.allSettled([call(one),two`SELECT claim_zg27_charge_v1(${first},gen_random_uuid(),${source},false) result`]);
 const created=race[0].status==='fulfilled';const charged=race[1].status==='fulfilled'&&race[1].value[0].result.allowed;
 assert.notEqual(created,charged,JSON.stringify(race));
 await one.unsafe("TRUNCATE installment_checkout_recovery_cases,installment_rounding_adjustments,installment_replacement_links,payment_links,zg27_charge_claims;UPDATE installment_payments SET status='pending',error_message=NULL;");
 }
 // Two real connections: reset-before-dispatch and dispatch-before-reset are exclusive.
 for(let iteration=0;iteration<4;iteration++){
   const link=(await call(one))[0].result.payment_link_id;
   await one`UPDATE installment_replacement_links SET state='checkout_pending',checkout_attempt_id=${ids.request} WHERE link_id=${link}`;
   const jobs=[()=>recovery(one,link),()=>two`UPDATE installment_replacement_links SET provider_dispatched_at=now() WHERE link_id=${link} AND state='checkout_pending' AND checkout_attempt_id=${ids.request} AND provider_dispatched_at IS NULL RETURNING link_id`];
   const outcome=await Promise.allSettled((iteration%2?jobs.toReversed():jobs).map(run=>run()));
   const [reset,dispatch]=iteration%2?outcome.toReversed():outcome;
   const resetWon=reset.status==='fulfilled'&&reset.value[0].result.recovery==='checkout_reset';
   const dispatched=dispatch.status==='fulfilled'&&dispatch.value.length===1;
   assert.notEqual(resetWon,dispatched,JSON.stringify(outcome));
   if(dispatched){assert.equal(reset.status,'rejected');assert.match(reset.reason.message,/bank_proof_required/);}
   await one.unsafe("TRUNCATE installment_checkout_recovery_cases,installment_rounding_adjustments,installment_replacement_links,payment_links;UPDATE installment_payments SET status='pending',error_message=NULL;");
 }
 const results=await Promise.all([call(one),call(two)]);assert.equal(results[0][0].result.payment_link_id,results[1][0].result.payment_link_id);
 assert.equal((await one`SELECT count(*)::int n FROM installment_payments WHERE status='cancelled'`)[0].n,2);
 const link=results[0][0].result.payment_link_id;
 const denied=(await two`SELECT claim_zg27_charge_v1(${first},gen_random_uuid(),'cron',false) result`)[0].result;assert.equal(denied.allowed,false);assert.equal(denied.reason,'debt_changed');
 const receipt=(db)=>db`SELECT record_installment_replacement_receipt_v1(${link},'synthetic-receipt',59333,'BYN',now(),NULL) result`;
 const settled=await Promise.all([receipt(one),receipt(two)]);assert.equal(settled[0][0].result.payment_id,settled[1][0].result.payment_id);
 assert.equal(Number((await one`SELECT paid_amount FROM orders_v2 WHERE id=${ids.order}`)[0].paid_amount),890);
 assert.equal((await one`SELECT count(*)::int n FROM orders_v2`)[0].n,1);
 await one.unsafe("TRUNCATE installment_checkout_recovery_cases,installment_rounding_adjustments,installment_replacement_links,payment_links;DELETE FROM payments_v2 WHERE provider_payment_id='synthetic-receipt';UPDATE orders_v2 SET paid_amount=296.67,status='partial';UPDATE installment_payments SET status='pending',error_message=NULL;");
 await one`INSERT INTO provider_subscriptions(order_id,subscription_v2_id,state) VALUES(${ids.order},${sub.id},'active')`;
 providers=[...(await one`SELECT id,updated_at FROM provider_subscriptions`)];
 await assert.rejects(call(one),/repayment_live_mandate_requires_reconciliation/);
 assert.equal((await one`SELECT count(*)::int n FROM payment_links`)[0].n,0);assert.equal((await one`SELECT count(*)::int n FROM installment_payments WHERE status='pending'`)[0].n,2);
 await one`UPDATE provider_subscriptions SET state='canceled'`;
 await one`UPDATE subscriptions_v2 SET auto_renew=true WHERE id=${sub.id}`;await assert.rejects(call(one),/auto_renew_requires_review/);await one`UPDATE subscriptions_v2 SET auto_renew=false WHERE id=${sub.id}`;
 const staged=(await call(one))[0].result.payment_link_id;
 // Future service-only recovery primitive: not dispatched by a production edge path in this draft.
 await one`UPDATE installment_replacement_links SET state='cancel_pending' WHERE link_id=${staged}`;
 await one`UPDATE payment_links SET meta=jsonb_set(meta,'{repayment,checkout_state}','"cancel_pending"'::jsonb) WHERE id=${staged}`;
 await one`UPDATE provider_subscriptions SET state='active'`;
 assert.equal((await one`SELECT state FROM installment_replacement_links WHERE link_id=${staged}`)[0].state,'cancel_pending');
 assert.equal((await one`SELECT finish_installment_replacement_cancel_v1(${staged}) ok`)[0].ok,false);
 await assert.rejects(one`SELECT record_installment_replacement_receipt_v1(${staged},'early-uid',59333,'BYN',now(),NULL)`,/ownership_unproven/);
 await one`UPDATE provider_subscriptions SET state='canceled'`;
 assert.equal((await one`SELECT finish_installment_replacement_cancel_v1(${staged}) ok`)[0].ok,true);
 assert.equal((await one`SELECT state FROM installment_replacement_links WHERE link_id=${staged}`)[0].state,'ready');
 // Expiration never releases an uncertain ownership hold.
 await one`UPDATE installment_replacement_links SET state='unknown' WHERE link_id=${staged}`;await one`UPDATE payment_links SET expires_at=now()-interval '1 day'`;
 await assert.rejects(call(one,'00000000-0000-4000-8000-000000000099',{...quote,expected_schedule:[...(await one`SELECT * FROM installment_payments`)]}),/repayment_uncertain_replacement_hold/);
 // Two provider-bound cycles settle the original order once; wrong identity and overpayment fail closed.
 await one.unsafe("TRUNCATE installment_checkout_recovery_cases,installment_rounding_adjustments,installment_replacement_links,payment_links,provider_subscriptions;UPDATE orders_v2 SET final_price=1290,paid_amount=430;UPDATE payments_v2 SET amount=430;UPDATE installment_payments SET amount=430,status='pending',error_message=NULL;");providers=[];
 const q2={...quote,paid_minor:43000,remaining_minor:86000,schedule_minor:[43000,43000],payment_type:'subscription',expected_schedule:[...(await one`SELECT * FROM installment_payments`)]};
 const finite=(await call(one,ids.request,q2))[0].result.payment_link_id;
 await assert.rejects(one`SELECT record_installment_replacement_receipt_v1(${finite},'finite-a',43000,'BYN',now(),'wrong')`,/receipt_amount/);
 await one`UPDATE installment_replacement_links SET provider_subscription_id='synthetic-provider' WHERE link_id=${finite}`;
 await assert.rejects(one`UPDATE installment_replacement_links SET provider_subscription_id='other-provider' WHERE link_id=${finite}`,/binding_immutable/);
 for(const uid of ['finite-a','finite-b'])await one`SELECT record_installment_replacement_receipt_v1(${finite},${uid},43000,'BYN',now(),'synthetic-provider')`;
 assert.equal(Number((await one`SELECT paid_amount FROM orders_v2 WHERE id=${ids.order}`)[0].paid_amount),1290);
 await assert.rejects(one`SELECT record_installment_replacement_receipt_v1(${finite},'finite-c',43000,'BYN',now(),'synthetic-provider')`,/above_remaining/);
 // Family-aware debt counts verified historical child receipts, never another purchase.
 await one.unsafe("TRUNCATE installment_checkout_recovery_cases,installment_rounding_adjustments,installment_replacement_links,payment_links;DELETE FROM payments_v2 WHERE provider_payment_id IN ('finite-a','finite-b');UPDATE orders_v2 SET final_price=1290,paid_amount=430,bepaid_subscription_id='old-bank';UPDATE installment_payments SET status='pending',amount=215,error_message=NULL;");
 const child='00000000-0000-4000-8000-000000000088';
 await one`INSERT INTO orders_v2(id,user_id,profile_id,product_id,tariff_id,currency,status,final_price,bepaid_subscription_id,meta) SELECT ${child},user_id,profile_id,product_id,tariff_id,currency,'paid',430,bepaid_subscription_id,jsonb_build_object('parent_order_id',id,'source','bepaid_rebill','payment_flow','bepaid_subscription_charge','materialized_from_payment_uid','child-receipt') FROM orders_v2 WHERE id=${ids.order}`;
 await one`INSERT INTO payments_v2(order_id,user_id,amount,currency,status,provider,provider_payment_id) VALUES(${child},${ids.user},430,'BYN','succeeded','bepaid','child-receipt')`;
 payments.splice(0,payments.length,...(await one`SELECT id,updated_at FROM payments_v2`));
 const q3={...quote,paid_minor:86000,remaining_minor:43000,schedule_minor:[43000],expected_schedule:[...(await one`SELECT * FROM installment_payments`)]};
 const familyLink=(await call(one,ids.request,q3))[0].result.payment_link_id;
 await one`SELECT record_installment_replacement_receipt_v1(${familyLink},'family-last',43000,'BYN',now(),NULL)`;
 assert.equal((await one`SELECT compute_order_financial_state(${ids.order}) result`)[0].result.recommended_status,'paid');
 assert.equal(Number((await one`SELECT paid_amount FROM orders_v2 WHERE id=${ids.order}`)[0].paid_amount),1290);assert.equal((await one`SELECT count(*)::int n FROM orders_v2`)[0].n,2);
 await one`UPDATE orders_v2 SET user_id=${ids.actor} WHERE id=${child}`;await assert.rejects(one`SELECT installment_replacement_family_v1(${ids.order})`,/family_identity_mismatch/);
 console.log('PASS historical child receipts included and child identity tampering rejected');
 console.log('PASS concurrent PR836 manual/cron versus replace, finite cycles provider binding and no overpayment');
 console.log('PASS real PR836 claim blocks replacement; cancelled rows reject cron; browser ACL; expired unknown holds');
 console.log('PASS staged provider activation refuses active mandate and early receipt; terminal provider required');
 console.log('PASS atomic cancel+link, unknown claim hold, unequal cents rejection, concurrent create/receipt idempotency, same original order paid');
}finally{await one?.end();await two?.end();if(started)execFileSync(join(bin,'pg_ctl'),['-D',join(dir,'db'),'-m','fast','-w','stop']);rmSync(dir,{recursive:true,force:true});}
