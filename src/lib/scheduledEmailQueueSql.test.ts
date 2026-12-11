import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import base from '../../supabase/migrations/20261014162634_manual_email_broadcast_queue.sql?raw';
import analytics from '../../supabase/migrations/20260817201724_83ce32a7-f560-498b-91ab-df70a973838e.sql?raw';
import migration from '../../supabase/migrations/20261211151500_scheduled_email_queue_lifecycle.sql?raw';
const account='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
async function fixture(){
 const db=new PGlite();
 await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
 CREATE TABLE broadcast_campaigns(id uuid PRIMARY KEY,status text,finished_at timestamptz,updated_at timestamptz);
 CREATE TABLE broadcast_templates(id uuid PRIMARY KEY,sent_count int default 0,failed_count int default 0,status text default 'scheduled',send_mode text default 'scheduled',next_run_at timestamptz,sent_at timestamptz,last_run_at timestamptz default now(),updated_at timestamptz,metadata jsonb default '{}');
 CREATE TABLE broadcast_runs(id uuid PRIMARY KEY,template_id uuid,campaign_id uuid,dry_run boolean default false,started_at timestamptz default now(),audience_count int default 0,sent_count int default 0,accepted_count int default 0,delivered_count int default 0,failed_count int default 0,skipped_count int default 0,opened_count int default 0,clicked_count int default 0,reply_count int default 0,finished_at timestamptz);
 CREATE TABLE broadcast_deliveries(id uuid PRIMARY KEY,campaign_id uuid,run_id uuid,channel text,status text,provider text,provider_message_id text,email_log_id uuid,telegram_message_id uuid,accepted_at timestamptz,delivered_at timestamptz,failed_at timestamptz,error_code text,error_message text,metadata jsonb default '{}',updated_at timestamptz,first_opened_at timestamptz,first_clicked_at timestamptz,first_replied_at timestamptz);
 CREATE TABLE broadcast_events(campaign_id uuid,delivery_id uuid,event_type text,source text,provider_event_id text,event_key text UNIQUE,occurred_at timestamptz,metadata jsonb);`);
 const start=analytics.indexOf('CREATE OR REPLACE FUNCTION public.analytics_apply_delivery_outcomes(');
 const end=analytics.indexOf('GRANT EXECUTE ON FUNCTION public.analytics_apply_delivery_outcomes(jsonb)',start);
 await db.exec(analytics.slice(start,end)+'GRANT EXECUTE ON FUNCTION public.analytics_apply_delivery_outcomes(jsonb) TO service_role;');
 await db.exec(base); await db.exec(migration);
 await db.query('INSERT INTO broadcast_templates(id)VALUES($1)',[id(99)]);
 await db.query("INSERT INTO broadcast_campaigns(id,status)VALUES($1,'running')",[id(99)]);
 await db.query('INSERT INTO broadcast_runs(id,template_id,campaign_id)VALUES($1,$1,$1)',[id(99)]);
 await db.exec("UPDATE broadcast_templates SET last_run_at=now()+interval '1 second'");
 return db;
}
async function delivery(db:PGlite,n:number,queue=true){
 await db.query("INSERT INTO broadcast_deliveries(id,campaign_id,run_id,channel,status)VALUES($1,$2,$2,'email','queued')",[id(n),id(99)]);
 if(queue) await db.query('SELECT enqueue_manual_broadcast_emails($1::jsonb)',[JSON.stringify([{delivery_id:id(n),account_id:account,recipient:'fixture@example.invalid',subject:'test',html:'<p>test</p>'}])]);
}
describe('scheduled queue lifecycle on isolated PostgreSQL',()=>{
 it('quarantines stale claims, preserves acceptance, and never backfills old rows',async()=>{
  const db=await fixture();try{
   await delivery(db,1);await delivery(db,2);await delivery(db,3,false);
   await db.query("UPDATE broadcast_email_queue SET status='processing',updated_at=now()-interval '11 minutes' WHERE delivery_id=$1",[id(1)]);
   await db.query('SELECT analytics_apply_delivery_outcomes($1::jsonb)',[JSON.stringify([{id:id(2),status:'accepted'}])]);
   await db.query('SELECT reconcile_broadcast_email_queue($1)',[account]);
   expect((await db.query('SELECT status FROM broadcast_email_queue ORDER BY delivery_id')).rows).toEqual([{status:'uncertain'},{status:'accepted'}]);
   expect((await db.query("SELECT status,metadata->>'outcome_unknown' AS unknown FROM broadcast_deliveries ORDER BY id")).rows).toEqual([{status:'failed',unknown:'true'},{status:'accepted',unknown:null},{status:'queued',unknown:null}]);
   expect((await db.query('SELECT * FROM claim_manual_broadcast_emails($1)',[account])).rows).toHaveLength(0);
   expect((await db.query('SELECT status FROM broadcast_campaigns')).rows).toEqual([{status:'running'}]);
  }finally{await db.close();}
 },30000);
 it('finishes run/campaign/template after terminal outcomes and preserves ACL',async()=>{
  const db=await fixture();try{
   await delivery(db,1);await delivery(db,2);
   await db.query("INSERT INTO broadcast_runs(id,template_id,campaign_id,started_at)VALUES($1,$2,$1,now()-interval '1 day')",[id(98),id(99)]);
   await db.query('SELECT analytics_apply_delivery_outcomes($1::jsonb)',[JSON.stringify([{id:id(1),status:'accepted'}])]);
   await db.query("UPDATE broadcast_email_queue SET status='uncertain',error_code='smtp_outcome_unknown' WHERE delivery_id=$1",[id(2)]);
   await db.query('SELECT reconcile_broadcast_email_queue($1)',[account]);
   expect((await db.query('SELECT status,finished_at IS NOT NULL AS finished FROM broadcast_campaigns')).rows).toEqual([{status:'partial',finished:true}]);
   expect((await db.query('SELECT status,sent_count,failed_count FROM broadcast_templates')).rows).toEqual([{status:'sent',sent_count:1,failed_count:1}]);
   await db.query('SELECT reconcile_broadcast_email_queue($1)',[account]);
   expect((await db.query('SELECT count(*)::int AS n FROM broadcast_events')).rows).toEqual([{n:2}]);
   await db.exec('SET ROLE authenticated');
   await expect(db.query('SELECT reconcile_broadcast_email_queue($1)',[account])).rejects.toThrow(/permission denied/);
  }finally{await db.close();}
 },30000);
 it('does not terminate a recurring template before dispatcher advances its schedule',async()=>{
  const db=await fixture();try{
   await delivery(db,1);
   await db.exec("UPDATE broadcast_templates SET status='recurring',send_mode='recurring',last_run_at=now()-interval '1 day'");
   await db.query('SELECT analytics_apply_delivery_outcomes($1::jsonb)',[JSON.stringify([{id:id(1),status:'accepted'}])]);
   await db.query('SELECT reconcile_broadcast_email_queue($1)',[account]);
   expect((await db.query('SELECT status,sent_at FROM broadcast_templates')).rows).toEqual([{status:'recurring',sent_at:null}]);
   await db.exec("UPDATE broadcast_templates SET next_run_at=now()+interval '1 day',last_run_at=now()+interval '1 second'");
   await db.query('SELECT reconcile_broadcast_email_queue($1)',[account]);
   expect((await db.query('SELECT status,sent_count FROM broadcast_templates')).rows).toEqual([{status:'recurring',sent_count:1}]);
  }finally{await db.close();}
 },30000);
 it('does not finalize an older queue slot while a newer dispatch prepares',async()=>{
  const db=await fixture();try{
   await delivery(db,1);
   await db.exec("UPDATE broadcast_templates SET status='recurring',send_mode='recurring'");
   await db.query('SELECT analytics_apply_delivery_outcomes($1::jsonb)',[JSON.stringify([{id:id(1),status:'accepted'}])]);
   await db.query("INSERT INTO broadcast_runs(id,template_id,campaign_id,started_at)VALUES($1,$2,$1,now()+interval '2 seconds')",[id(98),id(99)]);
   await db.query('SELECT reconcile_broadcast_email_queue($1)',[account]);
   expect((await db.query('SELECT status,sent_at FROM broadcast_templates')).rows).toEqual([{status:'recurring',sent_at:null}]);
  }finally{await db.close();}
 },30000);
 it('protects the schedule-lock phase before a new run exists and exposes a dead dispatcher',async()=>{
  const db=await fixture();try{
   await delivery(db,1);
   await db.query('SELECT analytics_apply_delivery_outcomes($1::jsonb)',[JSON.stringify([{id:id(1),status:'accepted'}])]);
   await db.exec("UPDATE broadcast_templates SET status='recurring',send_mode='recurring',email_queue_dispatch_started_at=now()");
   await db.query('SELECT reconcile_broadcast_email_queue($1)',[account]);
   expect((await db.query('SELECT status,sent_at FROM broadcast_templates')).rows).toEqual([{status:'recurring',sent_at:null}]);
   await db.exec("UPDATE broadcast_templates SET email_queue_dispatch_started_at=now()-interval '11 minutes'");
   await db.query('SELECT reconcile_broadcast_email_queue($1)',[account]);
   expect((await db.query("SELECT status,metadata->>'email_queue_dispatch_error' AS error FROM broadcast_templates")).rows).toEqual([{status:'paused',error:'dispatch_interrupted_no_retry'}]);
  }finally{await db.close();}
 },30000);
});
