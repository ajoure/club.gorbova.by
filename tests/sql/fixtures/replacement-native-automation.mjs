import {readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';

export function nativeFunction(prefix,name,expected){
 const paths=readdirSync('supabase/migrations').filter(x=>x.startsWith(prefix));assert.equal(paths.length,1);
 const text=readFileSync('supabase/migrations/'+paths[0],'utf8');
 const escaped=name.replaceAll('.','\\.');
 const matches=[...text.matchAll(new RegExp(`create(?: or replace)? function ${escaped}\\s*\\([\\s\\S]*?\\bas\\s+(\\$\\w*\\$)([\\s\\S]*?)\\1[^;]*;`,'gi'))];
 assert.ok(matches.length,name);const match=matches.at(-1);
 if(expected)assert.equal(createHash('sha256').update(match[2]).digest('hex'),expected,name+' production body drift');
 return match[0];
}

export async function installNativeAutomation(db,ids){
 const base=readFileSync('scripts/referrals/sale-date-fixture.sql','utf8');
 for(const statement of base.matchAll(/CREATE TABLE public\.([a-z_0-9]+)\([^\n]+;/g)){
  if(['orders_v2','payments_v2','audit_logs'].includes(statement[1]))continue;
  await db.unsafe(statement[0]);
 }
 await db.unsafe(`CREATE SCHEMA referral_private;
 ALTER TABLE orders_v2 ADD COLUMN offer_id uuid,ADD COLUMN pipeline_id uuid,ADD COLUMN pipeline_stage_id uuid,ADD COLUMN is_trial boolean DEFAULT false,ADD COLUMN customer_email text,ADD COLUMN checkout_purchase_key text;
 ALTER TABLE payments_v2 ADD COLUMN created_at timestamptz DEFAULT now(),ADD COLUMN refunds jsonb DEFAULT '[]',ADD COLUMN error_message text;
 ALTER TABLE subscriptions_v2 ADD COLUMN billing_type text,ADD COLUMN charge_attempts integer DEFAULT 0;
 ALTER TABLE provider_subscriptions ADD COLUMN last_error text;
 ALTER TABLE audit_logs ADD COLUMN actor_label text,ADD COLUMN created_at timestamptz DEFAULT now();
 ALTER TABLE referral_program_settings ADD COLUMN tracking_enabled boolean DEFAULT true,ADD COLUMN customer_discount_percent_bps integer DEFAULT 1000;
 ALTER TABLE products_v2 ADD COLUMN referral_customer_discount_percent_bps integer;
 CREATE TABLE referral_bonus_reservations(id uuid PRIMARY KEY,status text,partner_id uuid,amount_minor bigint,applied_order_id uuid,updated_at timestamptz);
 CREATE FUNCTION referral_emit_event(text,uuid,jsonb) RETURNS void LANGUAGE sql AS $$ INSERT INTO fixture_events VALUES($1,$2) $$;
 CREATE TABLE app_settings(key text PRIMARY KEY,value jsonb);
 CREATE TABLE crm_pipeline_stages(id uuid PRIMARY KEY,pipeline_id uuid,stage_type text,order_index int);
 CREATE TABLE crm_pipeline_automation_rules(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),pipeline_id uuid,stage_id uuid,status text,trigger_type text,trigger_field text,logical_id uuid DEFAULT gen_random_uuid(),version int DEFAULT 1,delay_minutes int DEFAULT 0,timezone text DEFAULT 'UTC',quiet_hours_start time,quiet_hours_end time);
 CREATE TABLE crm_pipeline_automation_jobs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),rule_id uuid,logical_id uuid,rule_version int,deal_id uuid,event_key text,event_payload jsonb,available_at timestamptz,UNIQUE(logical_id,rule_version,deal_id,event_key));
 CREATE TABLE telegram_funnel_crm_bindings(funnel_id uuid PRIMARY KEY,product_id uuid,pipeline_id uuid,paid_stage_id uuid);
 CREATE TABLE crm_archived_deal_duplicates(source_order_id uuid,restored_at timestamptz);
 CREATE TABLE crm_checkout_attempts(id uuid,order_id uuid,attempt_kind text,state text,result jsonb,updated_at timestamptz);
 INSERT INTO app_settings VALUES('feature_crm_pipeline_automation_v1','true');
 INSERT INTO referral_program_settings DEFAULT VALUES;
 INSERT INTO products_v2(id) VALUES('e71c0dbb-baf2-4b6c-a950-bf0f728708af');`);
 const creditFile=readdirSync('supabase/migrations').find(x=>x.startsWith('20260722010312_ddae1f52'));
 const creditDDL=readFileSync('supabase/migrations/'+creditFile,'utf8').match(/create table public\.referral_customer_credit_entries\s*\([\s\S]*?\n\);/i);assert.ok(creditDDL);await db.unsafe(creditDDL[0]);
 const funcs=[
 ['20261124081150_referral_sale_date_hold','referral_private.process_order_at','3581e3ff272fc1f0078afecb0d7410d5560e8f2fc6ccaebf960ebab692e12f20'],
 ['20261124081150_referral_sale_date_hold','public.referral_process_order','315038d419da4d55a81976496197a5747ff16a32594fe698a7e2c713f4c8975e'],
 ['20260723095730_48b3020d','public.referral_order_payment_trigger','4caa22f6eb65095b757fb0df77ab898f7064139065677a2028c414ea32e50230'],
 ['20260722010312_ddae1f52','public.referral_credit_subscription_payment','56e51028ff44ccff1a635f1a8962f86d4dcd8bd0c542a05687febccdcde41df7'],
 ['20260913124348_crm_checkout_discount_intents','public.referral_customer_credit_order_trigger','20ea2881214a99071dadf21742a86ec33c9971e6f141be25a5586f64027f563b'],
 ['20260913124348_crm_checkout_discount_intents','public.referral_apply_bonus_reservation_trigger','2ce8587f3b0e3cdf5274ba2e2c948bb684c79d8d10748392ed15093ca31017b2'],
 ['20260721181043_referrals_v1_core','public.referral_process_refund','f5e13d1bdeddaf93b3decf87ba7d5b5bcc321ced207222ec7d87d16120669546'],
 ['20260721181043_referrals_v1_core','public.referral_refund_trigger','553c2b90d0415e5182c8e91d4859026ac1984ae5f57cca4597d1d64523ff7a0c'],
 ['20261124181000_telegram_funnel_crm_stages','public.telegram_funnel_crm_has_paid','aa05f9fc11a9bec8c36791e7db89b5285bce8cfe9857a582f329ea53e798cc16'],
 ['20261124181000_telegram_funnel_crm_stages','public.telegram_funnel_crm_move','cb4ed9c5d93daf1ae3e267c40be4ca812953f6e8dfc4406706e498b0c229bd51'],
 ['20261124181000_telegram_funnel_crm_stages','public.telegram_funnel_crm_order_paid','94578b7c8ab0699b63eaca278dbdf8bbb056ec5486bf91572e471adbcf9a4d25'],
 ['20260723204642_47c95d5b','public.crm_pipeline_automation_next_available_at','0aa29d9d625ddc890b7a43827d85b2f2788f2e38e074cb9ccecfc5fa62f75fc6'],
 ['20260723204642_47c95d5b','public.crm_pipeline_automation_enqueue_payment_received','83316d55b4aa8fa54f4f2cc1733271a42d5edb54ba8b7c2c92f106347a7b7d1b'],
 ['20260723204642_47c95d5b','public.crm_pipeline_automation_enqueue_deal_field_changed','634a184ff62b18615efe7c8650874c3f1a68cc149caf3069d8644b40cad881b1'],
 ['20260913115920_crm_empty_deal_archive','public.crm_restore_archived_purchase_on_money','ec626dc7760beccecb070dcd151618fb1139728af3508db7a53a48810b8c2c3c'],
 ['20260913112356_crm_pending_purchase_claim','public.crm_finish_declined_charge_attempt','bbcbd25b267bfebec30a89b5db6576f2163e6bbde10c453632218ad34d307a07'],
 ['20261020202000_preserve_provider_billing_schedule','public.ensure_billing_alignment','d079de423526570209b209ebca5ce8ed4e01c6446cb57092b41e7f8a9739e866'],
 ['20260209184155_76a49e8d','public.fn_close_superseded_subscriptions','2873311d7977ebfcc261767da7adc85bb756f3cedfd35bed1c8962d8bf1c1d14'],
 ];
 for(const f of funcs)await db.unsafe(nativeFunction(...f));
 const core=readFileSync('supabase/migrations/20260721181043_referrals_v1_core.sql','utf8');for(const m of core.matchAll(/create trigger referral_payment_refund[a-z_]*[\s\S]*?;/gi))await db.unsafe(m[0]);
 await db.unsafe(`
 CREATE TRIGGER referral_order_paid_trigger AFTER INSERT OR UPDATE OF status,paid_amount ON orders_v2 FOR EACH ROW WHEN(NEW.status='paid') EXECUTE FUNCTION referral_order_payment_trigger();
 CREATE TRIGGER referral_payment_succeeded_trigger AFTER INSERT OR UPDATE OF status,paid_at ON payments_v2 FOR EACH ROW WHEN(NEW.status='succeeded' AND NEW.order_id IS NOT NULL) EXECUTE FUNCTION referral_order_payment_trigger();
 CREATE TRIGGER referral_credit_subscription_payment_trigger AFTER INSERT OR UPDATE OF status ON payments_v2 FOR EACH ROW WHEN(NEW.status IN ('succeeded','refunded') AND NEW.order_id IS NOT NULL) EXECUTE FUNCTION referral_credit_subscription_payment();
 CREATE TRIGGER referral_customer_credit_order_state AFTER INSERT OR UPDATE OF status ON orders_v2 FOR EACH ROW EXECUTE FUNCTION referral_customer_credit_order_trigger();
 CREATE TRIGGER referral_order_bonus_reservation_trigger AFTER INSERT OR UPDATE OF status ON orders_v2 FOR EACH ROW EXECUTE FUNCTION referral_apply_bonus_reservation_trigger();
 CREATE TRIGGER telegram_funnel_crm_order_paid AFTER INSERT OR UPDATE OF status,paid_amount ON orders_v2 FOR EACH ROW EXECUTE FUNCTION telegram_funnel_crm_order_paid();
 CREATE TRIGGER telegram_funnel_crm_payment_paid AFTER INSERT OR UPDATE OF status,refunded_amount,is_deleted ON payments_v2 FOR EACH ROW EXECUTE FUNCTION telegram_funnel_crm_order_paid();
 CREATE TRIGGER trg_crm_pipeline_automation_payment_received AFTER INSERT OR UPDATE OF status,is_deleted,order_id,transaction_type ON payments_v2 FOR EACH ROW EXECUTE FUNCTION crm_pipeline_automation_enqueue_payment_received();
 CREATE TRIGGER trg_crm_pipeline_automation_deal_field_changed AFTER UPDATE OF status,currency,is_trial,product_id,tariff_id,responsible_user_id,customer_email,paid_amount,final_price ON orders_v2 FOR EACH ROW EXECUTE FUNCTION crm_pipeline_automation_enqueue_deal_field_changed();
 CREATE TRIGGER crm_restore_archived_order_money BEFORE UPDATE OF status,paid_amount ON orders_v2 FOR EACH ROW EXECUTE FUNCTION crm_restore_archived_purchase_on_money();
 CREATE TRIGGER crm_restore_archived_payment_money AFTER INSERT OR UPDATE OF status,amount,refunded_amount ON payments_v2 FOR EACH ROW EXECUTE FUNCTION crm_restore_archived_purchase_on_money();
 CREATE TRIGGER crm_finish_declined_charge_attempt AFTER INSERT OR UPDATE OF status,provider_payment_id ON payments_v2 FOR EACH ROW EXECUTE FUNCTION crm_finish_declined_charge_attempt();
 CREATE TRIGGER trg_ensure_billing_alignment BEFORE INSERT OR UPDATE ON subscriptions_v2 FOR EACH ROW EXECUTE FUNCTION ensure_billing_alignment();
 CREATE TRIGGER trg_close_superseded_subscriptions AFTER INSERT OR UPDATE OF status ON subscriptions_v2 FOR EACH ROW EXECUTE FUNCTION fn_close_superseded_subscriptions();
 `);
}
