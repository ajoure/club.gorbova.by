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
 sql(`create role anon; create role authenticated; create role service_role; create table orders_v2(id uuid primary key,user_id uuid,profile_id uuid,product_id uuid,tariff_id uuid); create table subscriptions_v2(id uuid primary key default gen_random_uuid(),user_id uuid,profile_id uuid,order_id uuid,product_id uuid,tariff_id uuid,status text,access_start_at timestamptz,access_end_at timestamptz,next_charge_at timestamptz,payment_method_id uuid,auto_renew boolean,meta jsonb); insert into orders_v2 values('${id(1)}','${id(2)}','${id(3)}','${id(4)}','${id(5)}');`);
 sql(readFileSync(resolve('supabase/migrations/20261221130000_atomic_order_subscription.sql'),'utf8'));
 // A holds the order lock after its insert. B must block, then observe A's row.
 const a=asyncSql(`begin; ${call(candidate)} select pg_sleep(1); commit;`);
 await new Promise(r=>setTimeout(r,150));
 const b=asyncSql(call(candidate));await Promise.all([a,b]);
 assert.equal(sql('select count(*) from subscriptions_v2'),'1');
 assert.equal(JSON.parse(sql(call(candidate))).reused,true);
 for(const field of ['user_id','profile_id','product_id','tariff_id']) await assert.rejects(asyncSql(call({...candidate,[field]:id(99)})),/identity_mismatch/);
 assert.equal(sql("select has_function_privilege('anon','public.create_or_reuse_order_subscription(jsonb)','EXECUTE')"),'f');
 assert.equal(sql("select has_function_privilege('authenticated','public.create_or_reuse_order_subscription(jsonb)','EXECUTE')"),'f');
 assert.equal(sql("select has_function_privilege('service_role','public.create_or_reuse_order_subscription(jsonb)','EXECUTE')"),'t');
 sql("update subscriptions_v2 set meta=meta || '{\"manual_access_edit_last_at\":\"2026-12-21\"}'");await assert.rejects(asyncSql(call(candidate)),/reuse_not_proven/);
 } finally {if(!native) run('pg_ctl',['-D',data,'-m','fast','-w','stop']);}
});
