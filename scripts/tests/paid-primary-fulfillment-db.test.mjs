// Native PostgreSQL, private Unix socket, synthetic credentials only. Vault and
// pg_cron API fixtures exercise SQL/rollback semantics, not Vault encryption.
import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
const detected = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' });
const homebrew = '/opt/homebrew/opt/postgresql@17/bin';
const bin = process.env.CRON_AUTH_PG_BIN || (existsSync(join(homebrew, 'initdb')) ? homebrew : detected.stdout?.trim());
assert.ok(bin && existsSync(join(bin, 'initdb')), 'isolated PostgreSQL tools required');
const temp = mkdtempSync(join(tmpdir(), 'paid-primary-pg-'));
const data = join(temp, 'data'), socket = join(temp, 'socket'); mkdirSync(socket);
const args = ['-h', socket, '-p', '55463', '-d', 'postgres', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1'];
const run = (name, argv, input) => spawnSync(join(bin, name), argv, { encoding: 'utf8', input });
const command = (name, argv, input) => { const r = run(name, argv, input); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const sql = text => command('psql', args, text);
const migration=readFileSync(resolve(import.meta.dirname,'../../supabase/migrations/20261216152724_paid_primary_fulfillment_once.sql'),'utf8');
const ids={order:'10000000-0000-0000-0000-000000000001',receipt:'20000000-0000-0000-0000-000000000001',product:'30000000-0000-0000-0000-000000000001',user:'40000000-0000-0000-0000-000000000001',tariff:'50000000-0000-0000-0000-000000000001'};
const setup=`CREATE SCHEMA auth;CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role BYPASSRLS;
CREATE FUNCTION auth.role()RETURNS text LANGUAGE sql AS $$SELECT current_setting('request.jwt.claim.role',true)$$;
GRANT USAGE ON SCHEMA public,auth TO anon,authenticated,service_role;
CREATE TABLE scheduled_product_access(status text CONSTRAINT scheduled_product_access_status_check CHECK(status IN('scheduled','activating','activated','cancelled','failed')),activated_at timestamptz,CONSTRAINT activated_at_valid CHECK(status<>'activated' OR activated_at IS NOT NULL));
CREATE TABLE products_v2(id uuid PRIMARY KEY,code text,entitlement_mode text,meta jsonb);
CREATE TABLE tariffs(id uuid PRIMARY KEY,access_days integer,meta jsonb,price_monthly numeric DEFAULT 100,product_id uuid DEFAULT '${ids.product}');
CREATE TABLE orders_v2(id uuid PRIMARY KEY,user_id uuid,profile_id uuid,product_id uuid,tariff_id uuid,offer_id uuid,status text,currency text,final_price numeric DEFAULT 100,paid_amount numeric DEFAULT 100,is_deleted boolean DEFAULT false,is_trial boolean DEFAULT false,trial_end_at timestamptz,meta jsonb,purchase_snapshot jsonb,provider_payment_id text,transaction_type text DEFAULT 'payment',payment_classification text,provider_response jsonb,updated_at timestamptz DEFAULT now());
CREATE TABLE payments_v2(id uuid PRIMARY KEY,user_id uuid,order_id uuid,provider text,status text,amount numeric,refunded_amount numeric DEFAULT 0,is_deleted boolean DEFAULT false,paid_at timestamptz,currency text,provider_payment_id text,transaction_type text DEFAULT 'payment',payment_classification text,provider_response jsonb,updated_at timestamptz DEFAULT now());
CREATE TABLE order_groups(id uuid PRIMARY KEY,primary_order_id uuid,user_id uuid,status text);
CREATE TABLE order_group_items(id uuid DEFAULT gen_random_uuid(),order_group_id uuid,order_id uuid,product_id uuid,role text);
CREATE TABLE payment_refund_requests(order_group_item_id uuid,state text,access_action text);
CREATE TABLE composable_refund_intents(order_group_item_id uuid,status text,access_action text);
CREATE TABLE payment_methods(id uuid PRIMARY KEY,user_id uuid);
CREATE TABLE public.access_grant_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Event identity
  source_event_key TEXT NOT NULL,
  execution_key TEXT NOT NULL DEFAULT gen_random_uuid()::text,

  -- Lineage
  parent_event_key TEXT,
  parent_execution_key TEXT,

  -- Action
  action_type TEXT NOT NULL,
  status TEXT NOT NULL,
  reason_code TEXT NOT NULL,

  -- Source context
  source_event_type TEXT NOT NULL,
  source_subject_type TEXT NOT NULL,
  source_subject_ref TEXT,

  -- Target
  target_type TEXT NOT NULL,
  target_key TEXT NOT NULL,
  target_ref UUID,

  -- Actors
  user_id UUID,
  profile_id UUID,

  -- Source references
  order_id UUID,
  source_order_id UUID,
  source_subscription_id UUID,
  source_offer_id UUID,

  -- Result
  result JSONB,
  error_details JSONB,

  -- Metadata
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- v19: dictionary constraints
  CONSTRAINT chk_action_type CHECK (
    action_type IN ('grant','extend','revoke','expire','reactivate','skip','batch_start')
  ),
  CONSTRAINT chk_status CHECK (
    status IN ('granted','extended','skipped','failed','revoked','expired','reactivated','completed')
  ),
  CONSTRAINT chk_source_event_type CHECK (
    source_event_type IN ('webhook','cron','admin','manual','system','rule_engine')
  ),
  CONSTRAINT chk_source_subject_type CHECK (
    source_subject_type IN ('order','subscription','admin_action','import_batch','cron_job','system','rule_engine_trigger')
  ),

  -- v20: expanded target_type
  CONSTRAINT chk_target_type CHECK (
    target_type IN ('product','club','training_module','feature','batch','domain','menu_item','training_lesson','subscription_tier')
  ),

  -- v21: reason_code dictionary
  CONSTRAINT chk_reason_code CHECK (
    reason_code IN (
      'paid_order','trial_start','subscription_renew','subscription_extend',
      'admin_grant','bulk_import','rule_engine_bonus',
      'payment_failed','trial_expired','admin_cancel','subscription_expired',
      'admin_revoke','cron_cleanup','violation_kick',
      'duplicate_skip','already_active','no_matching_target',
      'batch_orchestration'
    )
  ),

  -- v21: action_type ↔ status cross-field guard
  CONSTRAINT chk_action_status_compat CHECK (
    CASE action_type
      WHEN 'grant'       THEN status IN ('granted','failed','skipped')
      WHEN 'extend'      THEN status IN ('extended','failed','skipped')
      WHEN 'revoke'      THEN status IN ('revoked','failed','skipped')
      WHEN 'expire'      THEN status IN ('expired','failed','skipped')
      WHEN 'reactivate'  THEN status IN ('reactivated','failed','skipped')
      WHEN 'skip'        THEN status IN ('skipped')
      WHEN 'batch_start' THEN status IN ('completed','failed')
      ELSE false
    END
  ),

  -- v22: batch row ↔ batch action symmetry
  CONSTRAINT chk_batch_row_contract CHECK (
    (action_type = 'batch_start' AND target_type = 'batch')
    OR
    (action_type <> 'batch_start' AND target_type <> 'batch')
  ),

  -- v22: parent keys pair (both or neither)
  CONSTRAINT chk_parent_keys_pair CHECK (
    (parent_event_key IS NULL AND parent_execution_key IS NULL)
    OR
    (parent_event_key IS NOT NULL AND parent_execution_key IS NOT NULL)
  ),

  -- v22: at least one subject reference
  CONSTRAINT chk_has_subject CHECK (
    order_id IS NOT NULL
    OR source_order_id IS NOT NULL
    OR source_subscription_id IS NOT NULL
    OR source_offer_id IS NOT NULL
    OR source_subject_ref IS NOT NULL
  )
);
CREATE UNIQUE INDEX uq_ledger_source_event_key ON public.access_grant_ledger(source_event_key);
CREATE TABLE audit_logs(id uuid NOT NULL DEFAULT gen_random_uuid(),actor_user_id uuid,action text NOT NULL,target_user_id uuid,meta jsonb,created_at timestamp with time zone NOT NULL DEFAULT now(),actor_type text NOT NULL DEFAULT 'user'::text,actor_label text,entity_type text,entity_id text);
ALTER TABLE audit_logs ADD CONSTRAINT audit_logs_actor_type_check CHECK(actor_type IN('user','system','service'));
CREATE TABLE entitlements(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid,profile_id uuid,product_id uuid,product_code text,status text,expires_at timestamptz,order_id uuid,meta jsonb,updated_at timestamptz DEFAULT now());
CREATE TABLE subscriptions_v2(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid,profile_id uuid,order_id uuid,product_id uuid,tariff_id uuid,status text,access_start_at timestamptz,access_end_at timestamptz,next_charge_at timestamptz,payment_method_id uuid,auto_renew boolean,billing_type text,meta jsonb,grace_period_started_at timestamptz,grace_period_ends_at timestamptz,grace_period_status text,updated_at timestamptz DEFAULT now());
CREATE SCHEMA cron;CREATE TABLE cron.job(jobid bigint GENERATED ALWAYS AS IDENTITY,jobname text,schedule text,command text);
CREATE FUNCTION cron.schedule(job_name text,period text,statement text)RETURNS bigint LANGUAGE sql AS $$INSERT INTO cron.job(jobname,schedule,command)VALUES($1,$2,$3)RETURNING jobid$$;
CREATE SCHEMA vault;CREATE TABLE vault.secrets(name text,decrypted_secret text);CREATE VIEW vault.decrypted_secrets AS SELECT * FROM vault.secrets;
INSERT INTO vault.secrets VALUES('bepaid_webhook_realtime_queue_cron_secret','synthetic-only-service-key');
CREATE SCHEMA net;CREATE TABLE net.requests(url text,headers jsonb,body jsonb);
CREATE FUNCTION net.http_post(url text,headers jsonb,body jsonb,timeout_milliseconds integer)RETURNS bigint LANGUAGE plpgsql AS $$BEGIN INSERT INTO net.requests VALUES($1,$2,$3);RETURN 1;END$$;
GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA public TO service_role;`;

const seed=()=>sql(`TRUNCATE audit_logs,access_grant_ledger,payment_refund_requests,composable_refund_intents,order_group_items,order_groups,paid_fulfillment_intents,paid_primary_fulfillments,entitlements,subscriptions_v2,payments_v2,orders_v2,products_v2,tariffs CASCADE;
INSERT INTO products_v2 VALUES('${ids.product}','synthetic','order_based_only','{}');
INSERT INTO tariffs(id,access_days,meta) VALUES('${ids.tariff}',30,'{}');
INSERT INTO orders_v2(id,user_id,product_id,tariff_id,status,currency)VALUES('${ids.order}','${ids.user}','${ids.product}','${ids.tariff}','paid','BYN');
INSERT INTO payments_v2(id,user_id,order_id,provider,status,amount,paid_at,currency,provider_payment_id)VALUES('${ids.receipt}','${ids.user}','${ids.order}','bepaid','succeeded',100,'2026-12-01Z','BYN','synthetic-only-receipt');`);
const invoke=(effects=[{stage:'telegram'}])=>`SET ROLE service_role;SET request.jwt.claim.role='service_role';
SELECT commit_paid_primary_fulfillment('${ids.order}','${ids.receipt}','${ids.product}',
jsonb_build_object('order',(SELECT to_jsonb(o)FROM orders_v2 o WHERE id='${ids.order}'),'receipt',(SELECT to_jsonb(p)FROM payments_v2 p WHERE id='${ids.receipt}'),'entitlement','null'::jsonb,'subscription','null'::jsonb,'cleanup_subscriptions','[]'::jsonb),
'${JSON.stringify({window:{start:'2026-12-01T00:00:00Z',end:'2026-12-31T00:00:00Z',rule:'tariff_duration'},entitlement:{mode:'insert',record:{product_code:'synthetic',status:'active',expires_at:'2026-12-31T00:00:00Z',meta:{synthetic:true}}},subscription:{mode:'none',record:{}},disable_auto_renew_ids:[],effects})}'::jsonb);`;
const spawnSql=text=>new Promise((resolve,reject)=>{const p=spawn(join(bin,'psql'),args);let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);p.on('close',code=>code===0?resolve(out.trim()):reject(Error(err)));p.stdin.end(text)});
test('native paid primary: concurrent callbacks, rollback, replay, unknown and legacy adoption',async()=>{
 command('initdb',['-D',data,'-A','trust','--no-locale','--encoding=UTF8']);
 command('pg_ctl',['-D',data,'-l',join(temp,'server.log'),'-o',`-h '' -k '${socket}' -p 55463`,'-w','start']);
 try{
 sql(setup);sql(migration);
 for(const match of migration.matchAll(/CREATE FUNCTION public\.(\w+)\((.*?)\)\s*RETURNS/gs)){
  const end=migration.indexOf('END $$;',match.index)+8,definition=migration.slice(match.index,end),body=definition.split('AS $$')[1].split('$$;')[0];
  const live=sql(`SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname='${match[1]}'`);
  assert.equal(live,createHash('sha256').update(body).digest('hex'));
 }

 sql("INSERT INTO scheduled_product_access(status)VALUES('manual_review')");assert.notEqual(run('psql',args,"INSERT INTO scheduled_product_access(status)VALUES('activated')").status,0);

 assert.equal(sql('SELECT count(*)FROM net.requests'),'0');
 assert.equal(sql("SELECT count(*)FROM cron.job WHERE jobname='paid-fulfillment-worker-tick' AND schedule='* * * * *'"),'1');
 const tick=sql('SELECT command FROM cron.job');assert.ok(tick.includes('vault.decrypted_secrets'));assert.ok(!tick.includes('synthetic-only-service-key'));sql(tick);
 assert.equal(sql('SELECT count(*)FROM net.requests'),'1');
 seed();
 const outcomes=await Promise.all([spawnSql('BEGIN;'+invoke()+"SELECT pg_sleep(0.2);COMMIT;"),spawnSql(invoke())]);
 assert.ok(outcomes.some(x=>x.includes('committed')));assert.ok(outcomes.some(x=>x.includes('replay')));
 assert.equal(sql('SELECT count(*)FROM entitlements'),'1');assert.equal(sql('SELECT count(*)FROM paid_primary_fulfillments'),'1');assert.equal(sql('SELECT count(*)FROM paid_fulfillment_intents'),'1');
 for(let i=0;i<10;i++)assert.match(sql(invoke()),/replay/);
 for(const c of [
  {meta:{},product:{access_window_rule:'calendar_month'},end:'2027-01-01T12:00:00Z'},
  {meta:{course_access:{kind:'fixed_exclusive_end',timezone:'Europe/Minsk',end_exclusive:'2027-04-30T21:00:00Z'}},end:'2027-04-30T21:00:00Z'},
  {meta:{course_access:{kind:'course_end_calendar_months',timezone:'Europe/Minsk',end_date:'2026-12-31',months:2}},end:'2027-02-28T20:59:59Z'},
  {meta:{course_access:{kind:'course_start_duration_days',timezone:'Europe/Minsk',start_date:'2026-12-01',days:30}},end:'2026-12-30T20:59:59Z'}
 ]){
  seed();sql(`UPDATE tariffs SET meta='${JSON.stringify(c.meta)}';UPDATE products_v2 SET meta='${JSON.stringify(c.product||{})}';`);
  assert.match(sql(invoke().replaceAll('2026-12-31T00:00:00Z',c.end)),/committed/);
 }
 seed();const badWindow=run('psql',args,invoke().replaceAll('2026-12-31T00:00:00Z','2099-12-31T00:00:00Z'));
 assert.notEqual(badWindow.status,0);assert.equal(sql('SELECT count(*)FROM entitlements'),'0');
 seed();sql(invoke());
 const addonSeed=()=>{
  seed();sql(`INSERT INTO products_v2 VALUES('3e43fb28-8322-41bc-bfee-714731bdc630','cb20','order_based_only','{}');
  INSERT INTO orders_v2(id,user_id,product_id,tariff_id,status,currency)VALUES('10000000-0000-0000-0000-000000000002','${ids.user}','3e43fb28-8322-41bc-bfee-714731bdc630','${ids.tariff}','partial_refund','BYN');
  UPDATE products_v2 SET code='cb_module_test' WHERE id='${ids.product}';
  UPDATE orders_v2 SET meta=jsonb_build_object('group_child_order',true,'group_payment_id','${ids.receipt}','group_primary_order_id','10000000-0000-0000-0000-000000000002','order_group_id','70000000-0000-0000-0000-000000000001')WHERE id='${ids.order}';
  UPDATE payments_v2 SET order_id='10000000-0000-0000-0000-000000000002',status='partially_refunded',refunded_amount=20;
  INSERT INTO order_groups VALUES('70000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000002','${ids.user}','partial_refund');
  INSERT INTO order_group_items VALUES('80000000-0000-0000-0000-000000000001','70000000-0000-0000-0000-000000000001','${ids.order}','${ids.product}','addon');
  INSERT INTO entitlements(user_id,product_id,product_code,status,expires_at,order_id)VALUES('${ids.user}','3e43fb28-8322-41bc-bfee-714731bdc630','cb20','active',now()+interval '180 days','10000000-0000-0000-0000-000000000002');`);
  return invoke().replaceAll('2026-12-31T00:00:00Z',sql("SELECT expires_at FROM entitlements WHERE product_code='cb20'")).replaceAll('"product_code":"synthetic"','"product_code":"cb_module_test"');
 };
 assert.match(sql(addonSeed()),/committed/);
 const addonIntent=sql('SELECT id FROM paid_fulfillment_intents');
 const addonEligible=()=>sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT paid_fulfillment_intent_is_eligible('${addonIntent}');`);
 assert.equal(addonEligible(),'t');sql("INSERT INTO composable_refund_intents VALUES('80000000-0000-0000-0000-000000000001','pending','reduce')");assert.equal(addonEligible(),'f');

 const revokedAddon=addonSeed();sql("INSERT INTO payment_refund_requests VALUES('80000000-0000-0000-0000-000000000001','requested','revoke')");
 assert.notEqual(run('psql',args,revokedAddon).status,0);assert.equal(sql('SELECT count(*)FROM paid_primary_fulfillments'),'0');
 seed();sql(invoke());
 seed();sql(`INSERT INTO tariffs(id,access_days,meta,price_monthly)VALUES('50000000-0000-0000-0000-000000000002',30,'{}',100);
 UPDATE tariffs SET price_monthly=200 WHERE id='${ids.tariff}';
 INSERT INTO subscriptions_v2(id,user_id,product_id,tariff_id,status,access_start_at,access_end_at,auto_renew,meta)VALUES('60000000-0000-0000-0000-000000000002','${ids.user}','${ids.product}','50000000-0000-0000-0000-000000000002','active','2026-11-01Z','2026-12-11Z',false,'{}');
 UPDATE products_v2 SET entitlement_mode='subscription_based';`);
 const prorated=invoke().replace("'subscription','null'::jsonb","'subscription',(SELECT to_jsonb(s)FROM subscriptions_v2 s)")
  .replace('"mode":"none","record":{}','"mode":"update","record":'+JSON.stringify({id:'60000000-0000-0000-0000-000000000002',status:'active',access_end_at:'2027-01-05T00:00:00Z',tariff_id:ids.tariff}))
  .replace('"rule":"tariff_duration"','"rule":"three_ds_proration"').replaceAll('2026-12-31T00:00:00Z','2027-01-05T00:00:00Z');
 assert.match(sql(prorated),/committed/);
 assert.equal(sql("SELECT access_end_at='2027-01-05Z'::timestamptz FROM subscriptions_v2"),'t');
 seed();sql(invoke());
 for(const mutation of [
  "UPDATE orders_v2 SET is_deleted=true",
  "UPDATE tariffs SET product_id='30000000-0000-0000-0000-000000000099'",
  "UPDATE payments_v2 SET status='failed'",
  "UPDATE payments_v2 SET refunded_amount=amount",
  "UPDATE payments_v2 SET transaction_type='authorization'",
  "UPDATE payments_v2 SET payment_classification='card_verification'",
  "UPDATE payments_v2 SET provider_response='{\"status\":\"authorized\"}'",
  "UPDATE payments_v2 SET user_id='40000000-0000-0000-0000-000000000099'",
  "UPDATE payments_v2 SET order_id=NULL"
 ]){
  seed();sql(mutation);assert.notEqual(run('psql',args,invoke()).status,0,mutation);
  assert.equal(sql('SELECT count(*)FROM entitlements'),'0');assert.equal(sql('SELECT count(*)FROM paid_primary_fulfillments'),'0');
 }
 seed();const forbidden=run('psql',args,invoke().replace('SET ROLE service_role;', 'SET ROLE authenticated;').replace("request.jwt.claim.role='service_role'","request.jwt.claim.role='authenticated'"));
 assert.notEqual(forbidden.status,0);assert.equal(sql('SELECT count(*)FROM entitlements'),'0');
 seed();sql(invoke());
 sql(`INSERT INTO payments_v2(id,user_id,order_id,provider,status,amount,paid_at,currency,provider_payment_id)VALUES('20000000-0000-0000-0000-000000000002','${ids.user}','${ids.order}','bepaid','succeeded',100,'2026-12-15Z','BYN','synthetic-second-instalment');`);
 assert.match(sql(invoke().replaceAll(ids.receipt,'20000000-0000-0000-0000-000000000002')),/receipt_identity_mismatch/);
 assert.equal(sql('SELECT count(*)FROM entitlements'),'1');assert.equal(sql('SELECT count(*)FROM paid_fulfillment_intents'),'1');
 seed();sql(invoke());
 seed();sql(`INSERT INTO entitlements(user_id,product_id,product_code,status,expires_at,meta)VALUES('${ids.user}','${ids.product}','synthetic','active','2026-12-15Z','{"existing":true}');`);
 const existingEnt=JSON.parse(sql('SELECT to_jsonb(e)FROM entitlements e'));
 const updateCall=invoke().replace("'entitlement','null'::jsonb","'entitlement',(SELECT to_jsonb(e)FROM entitlements e)")
  .replace('"mode":"insert","record":{"product_code":"synthetic"','"mode":"update","record":{"id":"'+existingEnt.id+'"');
 assert.match(sql(updateCall),/committed/);
 assert.equal(sql('SELECT count(*)FROM entitlements'),'1');assert.equal(sql("SELECT expires_at='2026-12-31Z'::timestamptz FROM entitlements"),'t');
 seed();sql(`INSERT INTO entitlements(user_id,product_id,product_code,status,expires_at,meta)VALUES('${ids.user}','${ids.product}','synthetic','active','2026-12-15Z','{}');`);
 const staleCall=invoke();assert.notEqual(run('psql',args,staleCall).status,0);assert.equal(sql('SELECT count(*)FROM paid_primary_fulfillments'),'0');
 assert.equal(sql("SELECT expires_at='2026-12-15Z'::timestamptz FROM entitlements"),'t');
 seed();sql(invoke());
 const intent=sql('SELECT id FROM paid_fulfillment_intents'),token='60000000-0000-0000-0000-000000000001';
 assert.match(sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT claim_paid_fulfillment_intent('${intent}','${token}');`),/true/);
 assert.equal(sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT finish_paid_fulfillment_intent('${intent}','${token}','unknown');`),'t');
 assert.match(sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT claim_paid_fulfillment_intent('${intent}','${token}');`),/false/);
 seed();const failed=run('psql',args,invoke([{stage:'telegram'},{stage:'telegram'}]));assert.notEqual(failed.status,0);assert.equal(sql('SELECT count(*)FROM entitlements'),'0');assert.equal(sql('SELECT count(*)FROM paid_primary_fulfillments'),'0');
 seed();sql(`INSERT INTO entitlements(user_id,product_id,product_code,status,expires_at,order_id,meta)VALUES('${ids.user}','${ids.product}','synthetic','active','2027-04-30Z','${ids.order}','{"legacy":true}');`);
 const before=sql('SELECT to_jsonb(e)FROM entitlements e');
 const entId=JSON.parse(before).id;
 const adopted=invoke().replace("'entitlement','null'::jsonb","'entitlement',(SELECT to_jsonb(e)FROM entitlements e)")
  .replace('"mode":"insert","record":{"product_code":"synthetic"','"mode":"update","record":{"id":"'+entId+'","product_code":"synthetic"')
  .replace('"expires_at":"2026-12-31T00:00:00Z"','"expires_at":"2027-04-30T00:00:00Z"');
 const legacyHeld=sql(adopted);assert.match(legacyHeld,/manual_review/);assert.match(legacyHeld,/missing_projection/);
 assert.equal(sql(adopted),legacyHeld);assert.equal(sql('SELECT to_jsonb(e)FROM entitlements e'),before);assert.equal(sql('SELECT count(*)FROM paid_fulfillment_intents'),'0');
 seed();sql(`INSERT INTO entitlements SELECT * FROM jsonb_populate_record(NULL::entitlements,'${before}'::jsonb)`);
 assert.match(sql(adopted.replace('"effects":[{"stage":"telegram"}]','"effects":[]')),/legacy_fulfilled/);
 assert.equal(sql('SELECT to_jsonb(e)FROM entitlements e'),before);assert.equal(sql('SELECT count(*)FROM paid_fulfillment_intents'),'0');
 seed();sql(`INSERT INTO entitlements SELECT * FROM jsonb_populate_record(NULL::entitlements,'${before}'::jsonb);
 UPDATE products_v2 SET entitlement_mode='subscription_based';
 INSERT INTO subscriptions_v2(id,user_id,product_id,order_id,tariff_id,status,access_start_at,access_end_at,auto_renew,meta)VALUES('60000000-0000-0000-0000-000000000009','${ids.user}','${ids.product}','${ids.order}','${ids.tariff}','active','2026-12-01Z','2027-04-30Z',false,'{"legacy":true}');`);
 const legacySubBefore=sql('SELECT to_jsonb(s) FROM subscriptions_v2 s');
 const subAdopt=adopted.replace("'subscription','null'::jsonb","'subscription',(SELECT to_jsonb(s)FROM subscriptions_v2 s)")
  .replace('"mode":"none","record":{}','"mode":"update","record":'+JSON.stringify({id:'60000000-0000-0000-0000-000000000009',status:'active',tariff_id:ids.tariff,access_end_at:'2026-12-31T00:00:00Z'}))
  .replace('"effects":[{"stage":"telegram"}]','"effects":[{"stage":"telegram"},{"stage":"getcourse"},{"stage":"documents"}]');
 const subHeld=sql(subAdopt);assert.match(subHeld,/missing_projection/);assert.match(subHeld,/manual_review/);assert.equal(sql(subAdopt),subHeld);
 assert.equal(sql('SELECT to_jsonb(e)FROM entitlements e'),before);assert.equal(sql('SELECT to_jsonb(s)FROM subscriptions_v2 s'),legacySubBefore);assert.equal(sql('SELECT count(*)FROM paid_fulfillment_intents'),'0');
 seed();sql(invoke([{stage:'telegram',payload:{notify_customer:false}}]));
 const silentBefore=sql('SELECT to_jsonb(e) FROM entitlements e');
 const upgrade=sql(invoke([{stage:'telegram',payload:{notify_customer:true}},{stage:'getcourse'}]));
 assert.match(upgrade,/manual_review/);assert.match(upgrade,/missing_projection/);
 assert.equal(sql('SELECT to_jsonb(e) FROM entitlements e'),silentBefore);
 assert.equal(sql('SELECT count(*)FROM paid_fulfillment_intents'),'1');
 assert.equal(sql("SELECT result->'projection_review'->>'reason' FROM paid_primary_fulfillments"),'missing_projection');
 seed();sql(`INSERT INTO entitlements(user_id,product_id,product_code,status,expires_at,order_id,meta)VALUES('${ids.user}','${ids.product}','synthetic','active','2026-12-15Z','${ids.order}','{"historical":true}');`);
 const historical=sql('SELECT to_jsonb(e)FROM entitlements e'),heldEnt=JSON.parse(historical).id;
 const heldCall=invoke().replace("'entitlement','null'::jsonb","'entitlement',(SELECT to_jsonb(e)FROM entitlements e)")
  .replace('"mode":"insert","record":{"product_code":"synthetic"','"mode":"update","record":{"id":"'+heldEnt+'","product_code":"synthetic"');
 assert.match(sql(heldCall),/legacy_window_unproven/);assert.match(sql(heldCall),/manual_review/);
 assert.equal(sql('SELECT to_jsonb(e)FROM entitlements e'),historical);
 assert.equal(sql('SELECT count(*)FROM paid_primary_fulfillments'),'1');assert.equal(sql('SELECT count(*)FROM paid_fulfillment_intents'),'0');
 seed();const eligibilityPaidAt=new Date(Date.now()-86400000).toISOString(),eligibilityEnd=new Date(new Date(eligibilityPaidAt).getTime()+30*86400000).toISOString();
 sql(`UPDATE payments_v2 SET paid_at='${eligibilityPaidAt}'`);
 sql(invoke().replaceAll('2026-12-01T00:00:00Z',eligibilityPaidAt).replaceAll('2026-12-31T00:00:00Z',eligibilityEnd));
 const eligibleId=sql('SELECT id FROM paid_fulfillment_intents');
 const eligible=()=>sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT paid_fulfillment_intent_is_eligible('${eligibleId}');`);
 assert.equal(eligible(),'t');
 sql("UPDATE entitlements SET status='revoked'");assert.equal(eligible(),'f');sql("UPDATE entitlements SET status='active'");
 sql("UPDATE entitlements SET expires_at='2026-12-15Z'");assert.equal(eligible(),'f');sql(`UPDATE entitlements SET expires_at='${eligibilityEnd}'`);
 sql("UPDATE entitlements SET meta=meta||jsonb_build_object('manual_access_edit_last_at',now())");assert.equal(eligible(),'f');sql("UPDATE entitlements SET meta=meta-'manual_access_edit_last_at'");
 sql("UPDATE paid_primary_fulfillments SET result=result||jsonb_build_object('access_end_at',now()-interval '1 second')");assert.equal(eligible(),'f');
 sql(`UPDATE paid_primary_fulfillments SET result=result||jsonb_build_object('access_end_at','${eligibilityEnd}')`);
 assert.equal(eligible(),'t');sql('UPDATE orders_v2 SET is_deleted=true');assert.equal(eligible(),'f');sql('UPDATE orders_v2 SET is_deleted=false');
 sql("UPDATE payments_v2 SET status='refunded',refunded_amount=amount");assert.equal(eligible(),'f');
 sql("UPDATE payments_v2 SET status='succeeded',refunded_amount=0");assert.equal(eligible(),'t');
 seed();sql("UPDATE orders_v2 SET is_trial=true,trial_end_at='2026-12-05Z'");
 const conversion=invoke().replace('"start":"2026-12-01T00:00:00Z"','"start":"2026-12-05T00:00:00Z"').replaceAll('2026-12-31T00:00:00Z','2027-01-04T00:00:00Z');
 assert.match(sql(conversion),/committed/);
 seed();assert.notEqual(run('psql',args,conversion).status,0);assert.equal(sql('SELECT count(*)FROM entitlements'),'0');
 seed();sql(`INSERT INTO entitlements(user_id,product_id,product_code,status,expires_at,order_id,meta)VALUES('${ids.user}','${ids.product}','synthetic','active','2026-12-15Z','${ids.order}','{}');
 UPDATE orders_v2 SET purchase_snapshot='{"course_access":{"kind":"fixed_exclusive_end","timezone":"Europe/Minsk","end_exclusive":"2026-12-31T00:00:00Z"},"planned_access_end_at":"2026-12-31T00:00:00Z"}';`);
 const repairEnt=sql('SELECT id FROM entitlements');
 const frozenRepair=invoke().replace("'entitlement','null'::jsonb","'entitlement',(SELECT to_jsonb(e)FROM entitlements e)")
  .replace('"mode":"insert","record":{"product_code":"synthetic"','"mode":"update","record":{"id":"'+repairEnt+'","product_code":"synthetic"');
 assert.match(sql(frozenRepair),/committed/);assert.equal(sql("SELECT expires_at='2026-12-31Z'::timestamptz FROM entitlements"),'t');
 seed();sql(invoke([{stage:'telegram'},{stage:'documents'},{stage:'notification'}]));
 const earlierIntents=JSON.parse(sql('SELECT jsonb_object_agg(stage,id) FROM paid_fulfillment_intents'));
 sql(`INSERT INTO orders_v2(id,user_id,product_id,tariff_id,status,currency)VALUES('10000000-0000-0000-0000-000000000003','${ids.user}','${ids.product}','${ids.tariff}','paid','BYN');
 INSERT INTO payments_v2(id,user_id,order_id,provider,status,amount,paid_at,currency,provider_payment_id)VALUES('20000000-0000-0000-0000-000000000003','${ids.user}','10000000-0000-0000-0000-000000000003','bepaid','succeeded',100,'2026-12-31Z','BYN','synthetic-new-period');`);
 const renewId=sql('SELECT id FROM entitlements');
 const renewal=invoke().replaceAll(ids.order,'10000000-0000-0000-0000-000000000003').replaceAll(ids.receipt,'20000000-0000-0000-0000-000000000003')
  .replace("'entitlement','null'::jsonb","'entitlement',(SELECT to_jsonb(e)FROM entitlements e)")
  .replace('"mode":"insert","record":{"product_code":"synthetic"','"mode":"update","record":{"id":"'+renewId+'","product_code":"synthetic"')
  .replaceAll('2026-12-31T00:00:00Z','2027-01-30T00:00:00Z').replace('"start":"2026-12-01T00:00:00Z"','"start":"2026-12-31T00:00:00Z"');
 assert.match(sql(renewal),/committed/);assert.equal(sql('SELECT count(*)FROM paid_primary_fulfillments'),'2');
 assert.equal(sql("SELECT expires_at='2027-01-30Z'::timestamptz FROM entitlements"),'t');
 const earlierEligible=stage=>sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT paid_fulfillment_intent_is_eligible('${earlierIntents[stage]}');`);
 assert.equal(earlierEligible('telegram'),'f');assert.equal(earlierEligible('documents'),'t');assert.equal(earlierEligible('notification'),'t');
 sql(`UPDATE payments_v2 SET status='refunded',refunded_amount=amount WHERE id='${ids.receipt}'`);
 for(const stage of Object.keys(earlierIntents))assert.equal(earlierEligible(stage),'f');
 sql(`UPDATE payments_v2 SET status='succeeded',refunded_amount=0 WHERE id='${ids.receipt}';UPDATE orders_v2 SET is_deleted=true WHERE id='${ids.order}'`);
 for(const stage of Object.keys(earlierIntents))assert.equal(earlierEligible(stage),'f');

 seed();sql(invoke());const retryIntent=sql('SELECT id FROM paid_fulfillment_intents');
 const retryClaim=()=>sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT claim_paid_fulfillment_intent('${retryIntent}','60000000-0000-0000-0000-000000000003');`);
 assert.match(retryClaim(),/true/);assert.match(retryClaim(),/false/);
 assert.equal(sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT finish_paid_fulfillment_intent('${retryIntent}','60000000-0000-0000-0000-000000000003','rejected');`),'t');
 assert.match(retryClaim(),/false/);sql("UPDATE paid_fulfillment_intents SET next_attempt_at=now()-interval '1 second'");assert.match(retryClaim(),/true/);
 sql("UPDATE paid_fulfillment_intents SET state='rejected',attempts=8,next_attempt_at=now()-interval '1 second'");assert.match(retryClaim(),/false/);
 seed();sql(`UPDATE orders_v2 SET meta='{"installment_count":3,"installment_per_payment_amount_byn":100,"installment":{"interval_days":30,"first_payment_delay_days":0}}'`);
 const financialSub={status:'active',tariff_id:ids.tariff,billing_type:'mit',auto_renew:false,access_start_at:'2026-12-01T00:00:00Z',access_end_at:'2026-12-31T00:00:00Z',next_charge_at:null,meta:{source:'bepaid_link_order_installment_fallback',model:'internal_installment',installment_count:3}};
 const installmentCall=invoke().replace('"mode":"none","record":{}','"mode":"insert","record":'+JSON.stringify(financialSub));
 assert.match(sql(installmentCall),/committed/);const financialId=sql('SELECT id FROM subscriptions_v2');
 assert.equal(sql("SELECT billing_type='mit' AND auto_renew=false AND meta->>'model'='internal_installment' FROM subscriptions_v2"),'t');
 assert.match(sql(installmentCall),new RegExp(financialId));assert.equal(sql('SELECT count(*)FROM subscriptions_v2'),'1');
 sql(`INSERT INTO payments_v2(id,user_id,order_id,provider,status,amount,paid_at,currency,provider_payment_id)VALUES('20000000-0000-0000-0000-000000000004','${ids.user}','${ids.order}','bepaid','succeeded',100,'2026-12-15Z','BYN','synthetic-next-instalment');`);
 assert.match(sql(installmentCall.replaceAll(ids.receipt,'20000000-0000-0000-0000-000000000004')),new RegExp(financialId));
 assert.equal(sql('SELECT count(*)FROM subscriptions_v2'),'1');assert.equal(sql('SELECT count(*)FROM paid_primary_fulfillments'),'1');
 seed();assert.notEqual(run('psql',args,installmentCall).status,0);assert.equal(sql('SELECT count(*)FROM entitlements'),'0');
 seed();const partialStart=new Date(Date.now()-86400000).toISOString(),partialEnd=new Date(new Date(partialStart).getTime()+30*86400000).toISOString();
 const partialCall=effects=>invoke(effects).replaceAll('2026-12-01T00:00:00Z',partialStart).replaceAll('2026-12-31T00:00:00Z',partialEnd);
 sql(`UPDATE orders_v2 SET status='partial';UPDATE payments_v2 SET paid_at='${partialStart}'`);
 sql(partialCall([{stage:'telegram'},{stage:'documents'},{stage:'notification'}]));
 const partialIntents=JSON.parse(sql('SELECT jsonb_object_agg(stage,id) FROM paid_fulfillment_intents'));
 const partialPrimary=sql(`SELECT to_jsonb(e) FROM entitlements e WHERE user_id='${ids.user}'`);
 const claimDeferred=stage=>sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT claim_paid_fulfillment_intent('${partialIntents[stage]}','60000000-0000-0000-0000-000000000005');`);
 for(let tick=0;tick<10;tick++)for(const stage of ['documents','notification'])assert.match(claimDeferred(stage),/false/);
 assert.equal(sql("SELECT bool_and(attempts=0 AND state='pending') FROM paid_fulfillment_intents WHERE stage IN('documents','notification')"),'t');
 assert.equal(sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT paid_fulfillment_intent_is_eligible('${partialIntents.telegram}');`),'t');
 assert.match(claimDeferred('telegram'),/true/);
 sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT finish_paid_fulfillment_intent('${partialIntents.telegram}','60000000-0000-0000-0000-000000000005','completed');`);
 const due=()=>sql("SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT count(*) FROM list_due_paid_fulfillment_operations();");
 assert.equal(due(),'0');
 for(let n=1;n<=26;n++){
  const suffix=String(n).padStart(12,'0'),oId='91000000-0000-0000-0000-'+suffix,pId='92000000-0000-0000-0000-'+suffix,uId='93000000-0000-0000-0000-'+suffix;
  sql(`INSERT INTO orders_v2(id,user_id,product_id,tariff_id,status,currency)VALUES('${oId}','${uId}','${ids.product}','${ids.tariff}','${n===26?'paid':'partial'}','BYN');
  INSERT INTO payments_v2(id,user_id,order_id,provider,status,amount,paid_at,currency,provider_payment_id)VALUES('${pId}','${uId}','${oId}','bepaid','succeeded',100,'${partialStart}','BYN','synthetic-readiness-${n}');`);
  assert.match(sql(partialCall([{stage:'documents'},{stage:'notification'}]).replaceAll(ids.order,oId).replaceAll(ids.receipt,pId)),/committed/);
 }
 assert.equal(due(),'1');
 assert.notEqual(run('psql',args,"SET ROLE authenticated;SET request.jwt.claim.role='authenticated';SELECT * FROM list_due_paid_fulfillment_operations();").status,0);
 sql(`UPDATE orders_v2 SET status='paid' WHERE id='${ids.order}'`);
 assert.equal(due(),'2');
 for(const stage of ['documents','notification']){
  assert.match(claimDeferred(stage),/true/);assert.match(claimDeferred(stage),/false/);
  sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT finish_paid_fulfillment_intent('${partialIntents[stage]}','60000000-0000-0000-0000-000000000005','completed');`);
 }
 assert.equal(due(),'1');assert.equal(sql(`SELECT to_jsonb(e) FROM entitlements e WHERE user_id='${ids.user}'`),partialPrimary);
 assert.equal(sql(`SELECT count(*) FROM subscriptions_v2 WHERE user_id='${ids.user}'`),'0');
 for(const attribution of ['physical','marker','unknown','empty','whitespace','unproved']){
 seed();sql(`UPDATE orders_v2 SET purchase_snapshot='{"course_access":{"kind":"fixed_exclusive_end","timezone":"Europe/Minsk","end_exclusive":"2026-12-31T00:00:00Z"}}';
 INSERT INTO entitlements(user_id,product_id,product_code,status,expires_at,order_id,meta)VALUES('${ids.user}','${ids.product}','synthetic','active','2026-12-15Z','${ids.order}','{"manual_access_edit_last_at":"2026-12-10T00:00:00Z"}');
 INSERT INTO subscriptions_v2(user_id,product_id,order_id,tariff_id,status,access_end_at,meta)VALUES('${ids.user}','${ids.product}','${ids.order}','${ids.tariff}','active','2026-12-15Z','{"manual_access_edit_last_at":"2026-12-10T00:00:00Z"}');`);
 if(!['unknown','empty','whitespace','unproved'].includes(attribution))sql(`UPDATE entitlements SET meta=meta||jsonb_build_object('manual_access_edit_last_order_id','${ids.order}');UPDATE subscriptions_v2 SET meta=meta||jsonb_build_object('manual_access_edit_last_order_id','${ids.order}');`);
 if(attribution!=='physical')sql(`INSERT INTO orders_v2(id,user_id,product_id,tariff_id,status,currency)VALUES('10000000-0000-0000-0000-000000000077','${ids.user}','${ids.product}','${ids.tariff}','paid','BYN');UPDATE entitlements SET order_id='10000000-0000-0000-0000-000000000077';UPDATE subscriptions_v2 SET order_id='10000000-0000-0000-0000-000000000077';`);
 if(['empty','whitespace','unproved'].includes(attribution))sql(`UPDATE entitlements SET meta=meta||jsonb_build_object('manual_access_edit_last_order_id','${attribution==='empty'?'':attribution==='whitespace'?'   ':'not-a-uuid'}');UPDATE subscriptions_v2 SET meta=meta||jsonb_build_object('manual_access_edit_last_order_id','${attribution==='empty'?'':attribution==='whitespace'?'   ':'not-a-uuid'}');`);
 const overrideEnt=JSON.parse(sql('SELECT to_jsonb(e) FROM entitlements e'));
 const overrideBefore=sql('SELECT jsonb_build_object(\'e\',(SELECT to_jsonb(e) FROM entitlements e),\'s\',(SELECT to_jsonb(s) FROM subscriptions_v2 s))');
 const overrideCall=invoke().replace("'entitlement','null'::jsonb","'entitlement',(SELECT to_jsonb(e) FROM entitlements e)").replace("'subscription','null'::jsonb","'subscription',(SELECT to_jsonb(s) FROM subscriptions_v2 s)")
 .replace('"mode":"insert","record":{"product_code":"synthetic"','"mode":"update","record":{"id":"'+overrideEnt.id+'","product_code":"synthetic"');
 const heldOverride=sql(overrideCall);assert.match(heldOverride,/manual_override_preserved/);assert.match(heldOverride,/manual_review/);assert.equal(sql(overrideCall),heldOverride);
 assert.equal(sql('SELECT jsonb_build_object(\'e\',(SELECT to_jsonb(e) FROM entitlements e),\'s\',(SELECT to_jsonb(s) FROM subscriptions_v2 s))'),overrideBefore);
 assert.equal(sql('SELECT count(*) FROM access_grant_ledger'),'0');assert.equal(sql('SELECT count(*) FROM audit_logs'),'0');
 sql(`INSERT INTO orders_v2(id,user_id,product_id,tariff_id,status,currency,purchase_snapshot)SELECT '10000000-0000-0000-0000-000000000008',user_id,product_id,tariff_id,status,currency,purchase_snapshot FROM orders_v2 WHERE id='${ids.order}';
 INSERT INTO payments_v2(id,user_id,order_id,provider,status,amount,paid_at,currency,provider_payment_id)VALUES('20000000-0000-0000-0000-000000000008','${ids.user}','10000000-0000-0000-0000-000000000008','bepaid','succeeded',100,'2026-12-01Z','BYN','synthetic-new-order-after-manual');`);
 const newAfterManual=overrideCall.replaceAll(ids.order,'10000000-0000-0000-0000-000000000008').replaceAll(ids.receipt,'20000000-0000-0000-0000-000000000008');
 if(['unknown','empty','whitespace','unproved'].includes(attribution)){assert.match(sql(newAfterManual),/manual_override_preserved/);assert.equal(sql('SELECT count(*) FROM audit_logs'),'0');}
 else{assert.match(sql(newAfterManual),/committed/);assert.match(sql(newAfterManual),/replay/);assert.equal(sql('SELECT count(*) FROM access_grant_ledger'),'1');assert.equal(sql("SELECT count(*) FROM audit_logs WHERE action='admin.grant_access' AND actor_type='system'"),'1');}

 }
 for(const foreign of [false,true]){
  seed();sql(`UPDATE orders_v2 SET purchase_snapshot='{"course_access":{"kind":"fixed_exclusive_end","timezone":"Europe/Minsk","end_exclusive":"2026-12-31T00:00:00Z"}}';
  INSERT INTO entitlements(user_id,product_id,product_code,status,expires_at,order_id,meta)VALUES('${ids.user}','${ids.product}','synthetic','active','2026-12-15Z','${ids.order}','{}');
  INSERT INTO access_grant_ledger(source_event_key,action_type,status,reason_code,source_event_type,source_subject_type,order_id,user_id,target_type,target_key,result)
  VALUES('gafo:webhook:${ids.order}','grant','granted','paid_order','webhook','order','${ids.order}','${foreign?'40000000-0000-0000-0000-000000000099':ids.user}','product','${ids.user}:${ids.product}','{"historical":true}');`);
  const ledgerBefore=sql('SELECT to_jsonb(l) FROM access_grant_ledger l'),e=JSON.parse(sql('SELECT to_jsonb(e) FROM entitlements e'));
  const repair=invoke().replace("'entitlement','null'::jsonb","'entitlement',(SELECT to_jsonb(e) FROM entitlements e)").replace('"mode":"insert","record":{"product_code":"synthetic"','"mode":"update","record":{"id":"'+e.id+'","product_code":"synthetic"');
  if(foreign){assert.notEqual(run('psql',args,repair).status,0);assert.equal(sql('SELECT count(*) FROM audit_logs'),'0');assert.equal(sql('SELECT count(*) FROM paid_primary_fulfillments'),'0');assert.equal(sql("SELECT expires_at='2026-12-15Z'::timestamptz FROM entitlements"),'t');}
  else{assert.match(sql(repair),/committed/);assert.match(sql(repair),/replay/);assert.equal(sql('SELECT count(*) FROM audit_logs'),'1');}
  assert.equal(sql('SELECT to_jsonb(l) FROM access_grant_ledger l'),ledgerBefore);assert.equal(sql('SELECT count(*) FROM access_grant_ledger'),'1');
 }
 seed();sql(`INSERT INTO payments_v2(id,user_id,order_id,provider,status,amount,paid_at,currency,provider_payment_id)VALUES('20000000-0000-0000-0000-000000000009','${ids.user}','${ids.order}','bepaid','succeeded',100,'2026-12-02Z','BYN','synthetic-extra-not-installment');`);
 assert.match(sql(invoke()),/receipt_identity_mismatch/);assert.match(sql(invoke()),/manual_review/);
 assert.equal(sql('SELECT count(*) FROM entitlements'),'0');assert.equal(sql('SELECT count(*) FROM audit_logs'),'0');assert.equal(sql('SELECT count(*) FROM access_grant_ledger'),'0');
 seed();let otherReady='';
 for(let n=1;n<=26;n++){
  const suffix=String(n).padStart(12,'0'),oId='94000000-0000-0000-0000-'+suffix,pId='95000000-0000-0000-0000-'+suffix,uId='96000000-0000-0000-0000-'+suffix;
  sql(`INSERT INTO orders_v2(id,user_id,product_id,tariff_id,status,currency)VALUES('${oId}','${uId}','${ids.product}','${ids.tariff}','paid','BYN');
  INSERT INTO payments_v2(id,user_id,order_id,provider,status,amount,paid_at,currency,provider_payment_id)VALUES('${pId}','${uId}','${oId}','bepaid','succeeded',100,'2026-12-01Z','BYN','synthetic-gc-readiness-${n}');`);
  const result=JSON.parse(sql(invoke([{stage:n===26?'telegram':'getcourse'}]).replaceAll(ids.order,oId).replaceAll(ids.receipt,pId)));
  if(n===26)otherReady=result.operation_id;
 }
 const gcDue=flag=>sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT coalesce(jsonb_agg(fulfillment_id),'[]') FROM list_due_paid_fulfillment_operations(${flag});`);
 assert.deepEqual(JSON.parse(gcDue('false')),[otherReady]);assert.equal(JSON.parse(gcDue('true')).length,20);
 assert.equal(sql("SELECT bool_and(state='pending' AND attempts=0) FROM paid_fulfillment_intents WHERE stage='getcourse'"),'t');
 const activeOther=sql(`SELECT id FROM paid_fulfillment_intents WHERE fulfillment_id='${otherReady}'`);
 const claimOther=()=>sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT claim_paid_fulfillment_intent('${activeOther}','60000000-0000-0000-0000-000000000022');`);
 assert.match(claimOther(),/true/);assert.match(claimOther(),/false/);
 sql(`SET ROLE service_role;SET request.jwt.claim.role='service_role';SELECT finish_paid_fulfillment_intent('${activeOther}','60000000-0000-0000-0000-000000000022','completed');`);
 assert.deepEqual(JSON.parse(gcDue('false')),[]);assert.equal(sql("SELECT bool_and(state='pending' AND attempts=0) FROM paid_fulfillment_intents WHERE stage='getcourse'"),'t');
 }finally{command('pg_ctl',['-D',data,'-m','fast','-w','stop']);}
});
