import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync} from 'node:fs';
import {spawn,spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
const native=process.env.ATOMIC_ORDER_NATIVE_TEST==='1';
const bin=native ? '/usr/bin' : '/opt/homebrew/opt/postgresql@17/bin',temp=mkdtempSync(join(tmpdir(),'order-sub-pg-')),data=join(temp,'data'),socket=join(temp,'socket');mkdirSync(socket);
const run=(name,args)=>{const r=spawnSync(join(bin,name),args,{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
const args=['-h',native?process.env.PGHOST:socket,'-p',native?process.env.PGPORT:'55458','-d',native?process.env.PGDATABASE:'postgres','-X','-qAt','-v','ON_ERROR_STOP=1'];
const sql=q=>run('psql',[...args,'-c',q]);
const asyncSql=q=>new Promise((ok,bad)=>{const p=spawn(join(bin,'psql'),[...args,'-c',q]);let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);p.on('exit',c=>c===0?ok(out.trim()):bad(Error(err)));});
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const candidate={order_id:id(1),user_id:id(2),profile_id:id(3),product_id:id(4),tariff_id:id(5),status:'active',access_start_at:'2026-12-21T12:00:00Z',access_end_at:'2027-01-21T12:00:00Z',auto_renew:false,meta:{granted_by:'grant-access-for-order',initial_order_id:id(1)}};
const call=c=>`select public.create_or_reuse_order_subscription('${JSON.stringify(c)}'::jsonb);`;
test('transactional create/reuse on real concurrent PostgreSQL sessions',async()=>{
 if(!native) {run('initdb',['-D',data,'-A','trust','--no-locale']);run('pg_ctl',['-D',data,'-l',join(temp,'pg.log'),'-o',`-h '' -k '${socket}' -p 55458`,'-w','start']);}
 try {
 sql(`create role anon; create role authenticated; create role service_role; create table orders_v2(id uuid primary key,user_id uuid,profile_id uuid,product_id uuid,tariff_id uuid); create type public.subscription_status as enum ('active','trial','past_due','superseded','canceled','expired','expired_reentry','suspended','pending'); create table audit_logs(action text,actor_type text,actor_label text,meta jsonb); create table subscriptions_v2(id uuid primary key default gen_random_uuid(),user_id uuid,profile_id uuid,order_id uuid,product_id uuid,tariff_id uuid,status public.subscription_status,access_start_at timestamptz,access_end_at timestamptz,next_charge_at timestamptz,payment_method_id uuid,auto_renew boolean,meta jsonb,created_at timestamptz default now(),updated_at timestamptz default now()); insert into orders_v2 values('${id(1)}','${id(2)}','${id(3)}','${id(4)}','${id(5)}');`);
 sql(readFileSync(resolve('supabase/migrations/20260209184155_76a49e8d-af0b-49c3-8da7-c911a1e99882.sql'),'utf8'));
 sql(`insert into subscriptions_v2(user_id,product_id,status,access_end_at) values('${id(2)}','${id(4)}','active','2026-01-21'); grant select,insert,update on all tables in schema public to service_role;`);
 sql(readFileSync(resolve('supabase/migrations/20261221130000_atomic_order_subscription.sql'),'utf8'));
 // A holds the order lock after its insert. B must block, then observe A's row.
 const waitFor=async(condition)=>{const end=Date.now()+5000;while(Date.now()<end){if(sql(condition)==='t')return;await new Promise(r=>setTimeout(r,20));}assert.fail('expected concurrent lock state');};
 const a=asyncSql(`set application_name='order-create-a'; begin; ${call(candidate)} select pg_sleep(2); commit;`);
 await waitFor("select exists(select 1 from pg_stat_activity where application_name='order-create-a' and wait_event='PgSleep')");
 const b=asyncSql(`set application_name='order-create-b'; ${call(candidate)}`);
 await waitFor("select exists(select 1 from pg_stat_activity where application_name='order-create-b' and wait_event_type='Lock')");
 const [created,reused]=await Promise.all([a,b]);
 assert.equal(JSON.parse(created).reused,false);assert.equal(JSON.parse(reused).reused,true);
 assert.equal(JSON.parse(created).id,JSON.parse(reused).id);
 assert.equal(sql(`select count(*) from subscriptions_v2 where order_id='${id(1)}'`),'1');
 assert.equal(JSON.parse(sql(`set role service_role; ${call(candidate)}`)).reused,true);
 assert.equal(sql("select count(*) from audit_logs where action='subscription.auto_superseded'"),'1');
 await assert.rejects(asyncSql(`set role anon; ${call(candidate)}`),/permission denied/);
 await assert.rejects(asyncSql(`set role authenticated; ${call(candidate)}`),/permission denied/);
 for(const field of ['user_id','profile_id','product_id','tariff_id']) await assert.rejects(asyncSql(call({...candidate,[field]:id(99)})),/identity_mismatch/);
 assert.equal(sql("select has_function_privilege('anon','public.create_or_reuse_order_subscription(jsonb)','EXECUTE')"),'f');
 assert.equal(sql("select has_function_privilege('authenticated','public.create_or_reuse_order_subscription(jsonb)','EXECUTE')"),'f');
 assert.equal(sql("select has_function_privilege('service_role','public.create_or_reuse_order_subscription(jsonb)','EXECUTE')"),'t');
 sql("update subscriptions_v2 set meta=meta || '{\"manual_access_edit_last_at\":\"2026-12-21\"}'");await assert.rejects(asyncSql(call(candidate)),/reuse_not_proven/);
 } finally {if(!native) run('pg_ctl',['-D',data,'-m','fast','-w','stop']);}
});
