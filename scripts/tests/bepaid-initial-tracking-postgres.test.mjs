import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync} from 'node:fs';
import {spawn,spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
const native=process.env.BEPAID_INITIAL_NATIVE_TEST==='1';
const bin=native?'/usr/bin':'/opt/homebrew/opt/postgresql@17/bin';
const temp=mkdtempSync(join(tmpdir(),'bepaid-initial-')),data=join(temp,'data'),socket=join(temp,'socket');mkdirSync(socket);
const run=(name,args)=>{const r=spawnSync(join(bin,name),args,{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
const args=['-h',native?process.env.PGHOST:socket,'-p',native?process.env.PGPORT:'55479','-d',native?process.env.PGDATABASE:'postgres','-X','-qAt','-v','ON_ERROR_STOP=1'];
const sql=q=>run('psql',[...args,'-c',q]);
const asyncSql=q=>new Promise((resolve,reject)=>{const p=spawn(join(bin,'psql'),[...args,'-c',q]);let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);p.on('exit',c=>c===0?resolve(out.trim()):reject(Error(err)));});
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const order='09d6c79f-748f-4639-94fe-b8fd60aeb81a',sub='6fd6f81d-41d7-40d0-9119-47d1d309148e',uid='2bde955b-c9d4-406c-b0ea-1ef1cdb98ec1';
const payment={provider:'bepaid',provider_payment_id:uid,status:'succeeded',amount:250,currency:'BYN',paid_at:'2026-12-25T12:38:47Z',transaction_type:'payment',meta:{tracking_id:`subv2:${sub}:order:${order}`}};
const call=(p=payment)=>`select public.settle_bepaid_initial_tracking_receipt_v1('${order}','${sub}','${JSON.stringify(p)}'::jsonb);`;
test('exact receipt wrapper: PostgreSQL locks, idempotency, foreign identity and money guards',async()=>{
 if(!native){run('initdb',['-D',data,'-A','trust','--no-locale']);run('pg_ctl',['-D',data,'-l',join(temp,'pg.log'),'-o',`-h '' -k '${socket}' -p 55479`,'-w','start']);}
 try{
 sql(`create role anon;create role authenticated;create role service_role;
 create table orders_v2(id uuid primary key,user_id uuid,profile_id uuid,product_id uuid,tariff_id uuid,status text,paid_amount numeric,final_price numeric,currency text,is_deleted boolean,meta jsonb,provider text,provider_payment_id text);
 create table subscriptions_v2(id uuid primary key,order_id uuid,user_id uuid,profile_id uuid,product_id uuid,tariff_id uuid,status text);
 create table provider_subscriptions(id uuid primary key default gen_random_uuid(),provider text,subscription_v2_id uuid,order_id uuid,user_id uuid,state text,meta jsonb);
 create table payments_v2(id uuid primary key default gen_random_uuid(),order_id uuid,user_id uuid,profile_id uuid,provider text,provider_payment_id text,status text,amount numeric,currency text,paid_at timestamptz,refunded_amount numeric,is_deleted boolean,meta jsonb,origin text,unique(provider,provider_payment_id));
 create table audit_logs(actor_type text,action text,entity_type text,entity_id text,meta jsonb);
 -- Downstream settlement stub: this suite exercises the NEW wrapper's real SQL and locks.
 create function crm_refresh_paid_purchase(uuid) returns void language sql as $$update orders_v2 set status='paid',paid_amount=final_price where id=$1$$;
 create function crm_settle_one_time_receipt(uuid,jsonb) returns jsonb language plpgsql as $$declare r uuid;begin insert into payments_v2(order_id,user_id,profile_id,provider,provider_payment_id,status,amount,currency,paid_at,meta) select id,user_id,profile_id,'bepaid',$2->>'provider_payment_id','succeeded',($2->>'amount')::numeric,$2->>'currency',($2->>'paid_at')::timestamptz,$2->'meta' from orders_v2 where id=$1 returning id into r;perform crm_refresh_paid_purchase($1);return jsonb_build_object('order_id',$1,'payment_id',r);end$$;
 insert into orders_v2 values('${order}','${id(1)}','${id(2)}','${id(3)}','${id(4)}','pending',0,250,'BYN',false,'{}',null,null);
 insert into subscriptions_v2 values('${sub}','${order}','${id(1)}','${id(2)}','${id(3)}','${id(4)}','past_due');
 insert into provider_subscriptions(provider,subscription_v2_id,order_id,user_id,state,meta) values('bepaid','${sub}','${order}','${id(1)}','pending','${JSON.stringify(payment.meta)}');`);
 sql(readFileSync(resolve('supabase/migrations/20261226130000_bepaid_initial_tracking_receipt.sql'),'utf8'));
 assert.equal(sql(`select has_function_privilege('authenticated','public.settle_bepaid_initial_tracking_receipt_v1(uuid,uuid,jsonb)','execute');`),'f');
 assert.throws(()=>sql(call({...payment,amount:249})),/identity_or_money/);
 sql(`update subscriptions_v2 set user_id='${id(9)}';`);assert.throws(()=>sql(call()),/identity_or_money/);sql(`update subscriptions_v2 set user_id='${id(1)}';`);
 const a=asyncSql(`begin;${call()}select pg_sleep(1);commit;`);
 await new Promise(r=>setTimeout(r,150));const b=asyncSql(call());await Promise.all([a,b]);
 assert.equal(sql('select count(*) from payments_v2'),'1');assert.equal(sql('select count(*) from orders_v2'),'1');assert.equal(JSON.parse(sql(call())).reused,true);
 assert.throws(()=>sql(call({...payment,provider_payment_id:id(19)})),/already_paid/);
 // Reverse ordering: manual receipt owns the order before the provider receipt.
 sql(`truncate payments_v2;update orders_v2 set status='paid',paid_amount=250;insert into payments_v2(order_id,status,amount) values('${order}','succeeded',250);`);
 assert.throws(()=>sql(call()),/already_paid/);assert.equal(sql('select count(*) from payments_v2'),'1');
 // Existing statement orphan is adopted atomically, never a new order.
 sql(`truncate payments_v2;update orders_v2 set status='pending',paid_amount=0;insert into payments_v2(provider,provider_payment_id,status,amount,currency,paid_at) values('bepaid','${uid}','succeeded',250,'BYN','2026-12-25T12:38:47Z');`);
 sql(call());assert.equal(sql(`select count(*) from payments_v2 where order_id='${order}'`),'1');assert.equal(sql('select count(*) from orders_v2'),'1');
 }finally{if(!native)run('pg_ctl',['-D',data,'-m','immediate','-w','stop']);}
});
